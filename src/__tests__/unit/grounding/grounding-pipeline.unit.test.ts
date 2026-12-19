import { readFileSync } from 'node:fs';
import type { RequestHandler } from '@sveltejs/kit';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { createChatPipeline } from '../../../lib/core/pipeline.js';
import { readChatSession } from '../../../lib/core/session-token.js';
import { createSignedHistory } from '../../../lib/core/signed-history.js';
import type {
	ChatContext,
	ChatPipelineConfig,
	ChatPipelineResult,
	ChatPipelineSuccess,
	ChatSource,
	GenerateInput,
	GenerateResult
} from '../../../lib/core/types.js';
import * as grounding from '../../../lib/grounding/index.js';
import { createGroundedSourceResolver } from '../../../lib/grounding/citations.js';
import { createGroundedOutputFilter } from '../../../lib/grounding/filter.js';
import { createGroundedGenerate } from '../../../lib/grounding/generate.js';
import type { GroundingOptions } from '../../../lib/grounding/types.js';
import type { ChatProvider, ProviderRequest } from '../../../lib/providers/types.js';
import { withAnswerCache, createMemoryAnswerCache } from '../../../lib/retrieval/answer-cache.js';
import { createFaqMatcher, withFaqShortCircuit } from '../../../lib/retrieval/faq.js';
import { createRetrieveHook } from '../../../lib/retrieval/pipeline.js';
import { createKnowledgeRetriever, markdownFilesSource } from '../../../lib/retrieval/sources.js';
import * as server from '../../../lib/server.js';
import { createSvelteKitChatHandler } from '../../../lib/sveltekit/handler.js';

const CTX: ChatContext = { userId: 'user-1', clientId: '192.0.2.1' };
const SECRET = 'grounding-test-secret-0123456789';
const NOW = Date.UTC(2026, 11, 19, 12, 0, 0);
const FILES = {
	'billing.md': '# Billing\n## Cancel a plan\nOpen billing and press cancel to stop your plan.',
	'hours.md': '# Opening hours\nWe open nine to five on weekdays.'
};
const RUNTIME_NAMES = [
	'DEFAULT_GROUNDING_ASSISTANT_NAME',
	'DEFAULT_GROUNDING_MAX_ANSWER_CHARS',
	'DEFAULT_GROUNDING_MAX_CONTEXT_CHARS',
	'DEFAULT_GROUNDING_MAX_DOCUMENT_CHARS',
	'DEFAULT_GROUNDING_MAX_DOCUMENTS',
	'DEFAULT_GROUNDING_UNKNOWN_TEXT',
	'buildGroundedPrompt',
	'buildGroundedSystemPrompt',
	'createGroundedGenerate',
	'createGroundedOutputFilter',
	'createGroundedSourceResolver',
	'extractCitedSources',
	'removeUnknownCitations',
	'selectGroundedDocuments'
];

function fakeProvider(reply: string | ((request: ProviderRequest) => string)) {
	const requests: ProviderRequest[] = [];
	const provider: ChatProvider = {
		name: 'fake',
		generate: vi.fn(async (request: ProviderRequest) => {
			requests.push(request);
			return {
				text: typeof reply === 'function' ? reply(request) : reply,
				provider: 'fake',
				model: 'm'
			};
		})
	};
	return { provider, requests };
}

async function groundedPipeline(
	reply: string | ((request: ProviderRequest) => string),
	extra: Partial<ChatPipelineConfig> = {},
	options: GroundingOptions = {},
	retrieval = true
) {
	const retriever = await createKnowledgeRetriever(
		markdownFilesSource(FILES, { urlFor: (path) => `/help/${path.replace(/\.md$/, '')}` })
	);
	const { provider, requests } = fakeProvider(reply);
	const pipeline = createChatPipeline({
		generate: createGroundedGenerate(provider, options),
		filterOutput: createGroundedOutputFilter(options),
		resolveSources: createGroundedSourceResolver(options),
		...(retrieval ? { retrieve: createRetrieveHook(retriever, { limit: 1 }) } : {}),
		now: () => NOW,
		...extra
	});
	return { pipeline, provider, requests };
}

function ok(result: ChatPipelineResult): ChatPipelineSuccess {
	if (!result.ok) throw new Error(`expected success, got ${result.code} at ${result.stage}`);
	return result;
}

describe('grounded hooks inside the chat pipeline', () => {
	it('given retrieval, the grounded generate, filter and resolver, when a question is answered, then the reply is filtered and sources list the cited document', async () => {
		const { pipeline, requests } = await groundedPipeline(
			'Press cancel in billing [1]. Also see [4].'
		);

		const result = ok(await pipeline.handle({ body: { message: 'how do I cancel my plan' } }, CTX));

		expect(result.reply).toBe('Press cancel in billing [1]. Also see.');
		expect(result.sources).toStrictEqual([
			{
				marker: 1,
				id: 'billing#0',
				title: 'Billing > Billing > Cancel a plan',
				url: '/help/billing',
				score: expect.any(Number)
			}
		]);
		expect(result.documents.map((doc) => doc.id)).toStrictEqual(['billing#0']);
		expect(requests[0]?.messages.at(-1)?.content).toContain(
			'<document number="1" title="Billing &gt; Billing &gt; Cancel a plan" url="/help/billing">'
		);
	});

	it('given no retrieval hook, when the model cites anyway, then the markers are removed and sources is an empty array', async () => {
		const { pipeline } = await groundedPipeline("I don't know. [1]", {}, {}, false);

		const result = ok(await pipeline.handle({ body: { message: 'anything' } }, CTX));

		expect(result.reply).toBe("I don't know.");
		expect(result.sources).toStrictEqual([]);
		expect('sources' in result).toBe(true);
	});

	it('given retrieval that finds nothing, when answered, then the prompt has an empty documents block and sources is empty', async () => {
		const { pipeline, requests } = await groundedPipeline("I don't know.");

		const result = ok(await pipeline.handle({ body: { message: 'zebra quartz' } }, CTX));

		expect(result.sources).toStrictEqual([]);
		expect(requests[0]?.messages.at(-1)?.content.startsWith('<documents>\n</documents>')).toBe(
			true
		);
	});

	it('given no resolveSources hook, when answered, then the result has no sources key at all', async () => {
		const result = ok(
			await createChatPipeline({
				generate: async () => ({ text: 'plain' }),
				now: () => NOW
			}).handle({ body: { message: 'hello' } }, CTX)
		);

		expect('sources' in result).toBe(false);
		expect(Object.keys(result).sort()).toStrictEqual(['documents', 'ok', 'reply', 'userMessage']);
	});

	it('given a session cap that cuts the reply, when sources are resolved, then they come from the final capped reply', async () => {
		const { pipeline } = await groundedPipeline(
			'Open billing and press cancel [1].',
			{ session: { secret: SECRET, maxAssistantChars: 20 } },
			{}
		);

		const result = ok(await pipeline.handle({ body: { message: 'how do I cancel my plan' } }, CTX));

		expect(result.reply).toBe('Open billing and pre');
		expect(result.sources).toStrictEqual([]);
	});

	it('given the filter removed the only citation of a document, when sources are resolved, then it is not listed', async () => {
		const { pipeline } = await groundedPipeline(
			'Press cancel [1].',
			{},
			{ blockedPatterns: [/\s*\[1\]/g] }
		);

		const result = ok(await pipeline.handle({ body: { message: 'how do I cancel my plan' } }, CTX));

		expect(result.reply).toBe('Press cancel.');
		expect(result.sources).toStrictEqual([]);
	});
});

describe('sources and the signed history', () => {
	it('given a session, when a grounded reply is signed, then the turns keep the exact wire format, hold no sources and verify on the next request', async () => {
		const { pipeline, requests } = await groundedPipeline('Press cancel in billing [1].', {
			session: { secret: SECRET }
		});
		const plain = createChatPipeline({
			generate: async () => ({ text: 'plain reply' }),
			now: () => NOW,
			session: { secret: SECRET }
		});

		const first = ok(await pipeline.handle({ body: { message: 'how do I cancel my plan' } }, CTX));
		const baseline = ok(await plain.handle({ body: { message: 'how do I cancel my plan' } }, CTX));

		expect(first.sources?.map((source) => source.id)).toStrictEqual(['billing#0']);
		expect(first.turns?.map((turn) => Object.keys(turn).sort())).toStrictEqual(
			baseline.turns?.map((turn) => Object.keys(turn).sort())
		);
		expect(first.turns?.[1]?.content).toBe(first.reply);
		expect(first.turns?.[0]?.content).toBe('how do I cancel my plan');
		expect(JSON.stringify(first.turns)).not.toContain('sources');
		expect(JSON.stringify(first.turns)).not.toContain('/help/billing');
		expect(JSON.stringify(first.turns)).not.toContain('billing#0');
		const session = await readChatSession(first.sessionToken, CTX.userId, SECRET, NOW);
		const verified = await createSignedHistory(
			{ sessionId: session?.sessionId ?? '' },
			SECRET
		).verify(first.turns);
		expect(verified.turns.map((turn) => turn.content)).toStrictEqual([
			'how do I cancel my plan',
			'Press cancel in billing [1].'
		]);

		const second = ok(
			await pipeline.handle(
				{
					body: {
						message: 'what about hours',
						history: first.turns,
						sessionToken: first.sessionToken
					}
				},
				CTX
			)
		);

		expect(second.turns).toHaveLength(2);
		expect(requests[1]?.messages.slice(0, 2)).toStrictEqual([
			{ role: 'user', content: 'how do I cancel my plan' },
			{ role: 'assistant', content: 'Press cancel in billing [1].' }
		]);
		expect(requests[1]?.messages.at(-1)?.content).toContain('<document number="1"');
	});

	it('given a client that sends sources inside its history, when signed history is on, then the forged field never reaches the model or the signed turns', async () => {
		const { pipeline, requests } = await groundedPipeline('Done [1].', {
			session: { secret: SECRET }
		});
		const first = ok(await pipeline.handle({ body: { message: 'how do I cancel my plan' } }, CTX));
		const forged = first.turns?.map((turn) => ({ ...turn, sources: [{ id: 'evil' }] }));

		const second = ok(
			await pipeline.handle(
				{ body: { message: 'again', history: forged, sessionToken: first.sessionToken } },
				CTX
			)
		);

		expect(JSON.stringify(requests[1])).not.toContain('evil');
		expect(JSON.stringify(second.turns)).not.toContain('evil');
	});
});

describe('resolveSources contract', () => {
	const bad: Array<[string, unknown]> = [
		['not an array', 'nope'],
		['missing title', [{ marker: 1, id: 'a' }]],
		['zero marker', [{ marker: 0, id: 'a', title: 't' }]],
		['fractional marker', [{ marker: 1.5, id: 'a', title: 't' }]],
		['string marker', [{ marker: '1', id: 'a', title: 't' }]],
		['numeric url', [{ marker: 1, id: 'a', title: 't', url: 5 }]],
		['non finite score', [{ marker: 1, id: 'a', title: 't', score: Number.NaN }]],
		['null entry', [null]]
	];

	it('given a resolver that returns a malformed list, when answered, then the pipeline answers CHAT_UNAVAILABLE at the output stage and charges nothing', async () => {
		for (const [name, value] of bad) {
			const consume = vi.fn(() => ({ usedBefore: 0, usedAfter: 1, limit: 10 }));

			const result = await createChatPipeline({
				generate: async () => ({ text: 'x' }),
				resolveSources: () => value as ChatSource[],
				budget: { isExhausted: () => false, consume },
				now: () => NOW
			}).handle({ body: { message: 'hello' } }, CTX);

			expect(result, name).toMatchObject({ ok: false, code: 'CHAT_UNAVAILABLE', stage: 'output' });
			expect(consume, name).not.toHaveBeenCalled();
		}
	});

	it('given a resolver that throws or rejects, when answered, then the stage is output and the cause is the thrown error', async () => {
		const failure = new Error('resolver down');

		const thrown = await createChatPipeline({
			generate: async () => ({ text: 'x' }),
			resolveSources: () => {
				throw failure;
			}
		}).handle({ body: { message: 'hello' } }, CTX);
		const rejected = await createChatPipeline({
			generate: async () => ({ text: 'x' }),
			resolveSources: () => Promise.reject(failure)
		}).handle({ body: { message: 'hello' } }, CTX);

		for (const result of [thrown, rejected]) {
			expect(result).toMatchObject({ ok: false, code: 'CHAT_UNAVAILABLE', stage: 'output' });
			expect(!result.ok && result.cause).toBe(failure);
		}
	});

	it('given a resolver that returns extra fields, when answered, then only the typed fields are returned and the resolver array is not shared', async () => {
		const returned = [
			{ marker: 1, id: 'a', title: 'A', url: '/a', score: 0.5, secret: 'leak', extra: { x: 1 } }
		];

		const result = ok(
			await createChatPipeline({
				generate: async () => ({ text: 'x' }),
				resolveSources: () => returned as unknown as ChatSource[]
			}).handle({ body: { message: 'hello' } }, CTX)
		);

		expect(result.sources).toStrictEqual([
			{ marker: 1, id: 'a', title: 'A', url: '/a', score: 0.5 }
		]);
		expect(result.sources).not.toBe(returned);
	});

	it('given a resolver, when answered, then it receives the final reply, the pipeline documents and the context once per request', async () => {
		const resolveSources = vi.fn(() => [] as ChatSource[]);
		const retriever = await createKnowledgeRetriever(markdownFilesSource(FILES));
		const pipeline = createChatPipeline({
			generate: async () => ({ text: 'raw reply [1]' }),
			filterOutput: ({ text }) => text.toUpperCase(),
			retrieve: createRetrieveHook(retriever, { limit: 1 }),
			resolveSources,
			now: () => NOW
		});

		const result = ok(await pipeline.handle({ body: { message: 'cancel my plan' } }, CTX));

		expect(resolveSources).toHaveBeenCalledTimes(1);
		expect(resolveSources).toHaveBeenCalledWith({
			reply: 'RAW REPLY [1]',
			documents: result.documents,
			ctx: CTX
		});
	});
});

describe('grounding with caches and the FAQ short-circuit', () => {
	it('given the answer cache around the grounded generate, when the same question repeats, then the provider runs once and sources are still resolved for the cached reply', async () => {
		const retriever = await createKnowledgeRetriever(
			markdownFilesSource(FILES, { urlFor: (path) => `/help/${path}` })
		);
		const { provider } = fakeProvider('Press cancel [1].');
		const pipeline = createChatPipeline({
			generate: withAnswerCache(createGroundedGenerate(provider), {
				cache: createMemoryAnswerCache(),
				ttlMs: 60_000,
				corpusVersion: () => retriever.version(),
				configVersion: 'grounding-1'
			}),
			filterOutput: createGroundedOutputFilter(),
			resolveSources: createGroundedSourceResolver(),
			retrieve: createRetrieveHook(retriever, { limit: 1 }),
			now: () => NOW
		});

		const first = ok(await pipeline.handle({ body: { message: 'how do I cancel my plan' } }, CTX));
		const second = ok(await pipeline.handle({ body: { message: 'how do I cancel my plan' } }, CTX));

		expect(provider.generate).toHaveBeenCalledTimes(1);
		expect(second.reply).toBe(first.reply);
		expect(second.sources).toStrictEqual(first.sources);
		expect(second.sources?.map((source) => source.id)).toStrictEqual(['billing#0']);
	});

	it('given an FAQ entry, when its answer short-circuits the model, then sources is an empty array', async () => {
		const { provider } = fakeProvider('model');
		const pipeline = createChatPipeline({
			generate: withFaqShortCircuit(
				createGroundedGenerate(provider),
				createFaqMatcher([{ id: 'hours', question: 'When are you open?', answer: 'Nine to five.' }])
			),
			filterOutput: createGroundedOutputFilter(),
			resolveSources: createGroundedSourceResolver(),
			now: () => NOW
		});

		const result = ok(await pipeline.handle({ body: { message: 'when are you open' } }, CTX));

		expect(result.reply).toBe('Nine to five.');
		expect(result.sources).toStrictEqual([]);
		expect(provider.generate).not.toHaveBeenCalled();
	});
});

describe('interleaving', () => {
	it('given many concurrent questions, when answered, then each result carries its own reply and sources and results share no arrays', async () => {
		const { pipeline } = await groundedPipeline((request) => {
			const content = request.messages.at(-1)?.content ?? '';
			return content.includes('Open billing') ? 'Billing it is [1].' : 'Hours it is [1].';
		});

		const results = await Promise.all(
			Array.from({ length: 12 }, async (_, index) => {
				await Promise.resolve();
				const message = index % 2 === 0 ? 'cancel my plan' : 'weekdays hours';
				return ok(await pipeline.handle({ body: { message } }, CTX));
			})
		);

		results.forEach((result, index) => {
			expect(result.sources?.map((source) => source.id)).toStrictEqual([
				index % 2 === 0 ? 'billing#0' : 'hours#0'
			]);
			expect(result.reply).toBe(index % 2 === 0 ? 'Billing it is [1].' : 'Hours it is [1].');
		});
		results[0]?.sources?.push({ marker: 9, id: 'x', title: 'x' });
		expect(results[2]?.sources).toHaveLength(1);
	});
});

describe('SvelteKit adapter', () => {
	type HandlerEvent = Parameters<RequestHandler>[0];

	function event(body: unknown): HandlerEvent {
		return {
			request: new Request('http://localhost/api/chat', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(body)
			}),
			locals: {},
			getClientAddress: () => '192.0.2.1'
		} as unknown as HandlerEvent;
	}

	async function post(handler: RequestHandler, body: unknown) {
		const response = (await handler(event(body))) as Response;
		return { response, json: (await response.json()) as Record<string, unknown> };
	}

	it('given the grounded hooks, when posted, then the JSON carries sources beside the existing fields', async () => {
		const retriever = await createKnowledgeRetriever(
			markdownFilesSource(FILES, { urlFor: () => '/help' })
		);
		const { provider } = fakeProvider('Press cancel [1].');
		const handler = createSvelteKitChatHandler({
			generate: createGroundedGenerate(provider),
			filterOutput: createGroundedOutputFilter(),
			resolveSources: createGroundedSourceResolver(),
			retrieve: createRetrieveHook(retriever, { limit: 1 }),
			session: { secret: SECRET },
			now: () => NOW
		});

		const { response, json } = await post(handler, { message: 'how do I cancel my plan' });

		expect(response.status).toBe(200);
		expect(Object.keys(json).sort()).toStrictEqual([
			'message',
			'sessionToken',
			'sources',
			'success',
			'turns'
		]);
		expect(json.message).toBe('Press cancel [1].');
		expect(json.sources).toStrictEqual([
			{
				marker: 1,
				id: 'billing#0',
				title: 'Billing > Billing > Cancel a plan',
				url: '/help',
				score: expect.any(Number)
			}
		]);
		expect(JSON.stringify(json.turns)).not.toContain('sources');
	});

	it('given no resolveSources, when posted, then the JSON has no sources key and the old shape is unchanged', async () => {
		const handler = createSvelteKitChatHandler({
			generate: async () => ({ text: 'echo' }),
			now: () => NOW
		});

		const { response, json } = await post(handler, { message: 'hello' });

		expect(response.status).toBe(200);
		expect(json).toStrictEqual({ success: true, message: 'echo' });
	});

	it('given grounded hooks, when a request is refused, then the error body has no sources', async () => {
		const { provider } = fakeProvider('x');
		const handler = createSvelteKitChatHandler({
			generate: createGroundedGenerate(provider),
			resolveSources: createGroundedSourceResolver(),
			now: () => NOW
		});

		const { response, json } = await post(handler, { message: '' });

		expect(response.status).toBe(400);
		expect('sources' in json).toBe(false);
	});
});

describe('entries and package exports', () => {
	it('given the grounding entry, when its runtime exports are listed, then exactly the documented names are exported', () => {
		expect(Object.keys(grounding).sort()).toStrictEqual([...RUNTIME_NAMES].sort());
	});

	it('given the server entry, when its exports are listed, then every grounding name is the same value and the earlier names stay', () => {
		const entry = server as Record<string, unknown>;

		for (const name of RUNTIME_NAMES) {
			expect(entry[name], name).toBe((grounding as Record<string, unknown>)[name]);
		}
		for (const name of [
			'buildSystemPrompt',
			'createChatHandler',
			'createChatPipeline',
			'generateWithProvider',
			'createRetrieveHook'
		]) {
			expect(typeof entry[name], name).toBe('function');
		}
	});

	it('given package.json, when its exports map is read, then ./grounding points at the packaged files and the earlier entries stay', () => {
		const pkg = JSON.parse(
			readFileSync(new URL('../../../../package.json', import.meta.url), 'utf8')
		) as { exports: Record<string, unknown> };

		expect(pkg.exports['./grounding']).toStrictEqual({
			types: './dist/grounding/index.d.ts',
			default: './dist/grounding/index.js'
		});
		expect(Object.keys(pkg.exports)).toEqual(
			expect.arrayContaining([
				'.',
				'./server',
				'./core',
				'./providers',
				'./retrieval',
				'./sveltekit'
			])
		);
	});

	it('given the public types, when imported, then ChatSource and the pipeline additions have their documented shapes', () => {
		expectTypeOf<ChatSource>().toEqualTypeOf<{
			marker: number;
			id: string;
			title: string;
			url?: string;
			score?: number;
		}>();
		expectTypeOf<ChatPipelineSuccess>()
			.toHaveProperty('sources')
			.toEqualTypeOf<ChatSource[] | undefined>();
		expectTypeOf<ChatPipelineConfig>().toHaveProperty('resolveSources');
		expectTypeOf<server.ChatSource>().toEqualTypeOf<ChatSource>();
		expectTypeOf<server.GroundingOptions>().toHaveProperty('escalationUrl');
		expectTypeOf<GenerateResult>().not.toHaveProperty('sources');
		expectTypeOf<GenerateInput>().not.toHaveProperty('sources');
		const source: ChatSource = { marker: 1, id: 'a', title: 'A' };
		expect(Object.keys(source)).toStrictEqual(['marker', 'id', 'title']);
	});

	it('given the legacy prompt builder, when it is still imported from the server entry, then it is the same function as before', async () => {
		const legacy = await import('../../../lib/server/prompt-builder.js');

		expect(server.buildSystemPrompt).toBe(legacy.buildSystemPrompt);
		expect(
			server.buildSystemPrompt({
				name: 'Acme',
				description: 'Acme app.',
				aboutSection: 'About text',
				faqItems: [],
				importantLinks: []
			})
		).toContain('You are a friendly support assistant for Acme.');
	});
});
