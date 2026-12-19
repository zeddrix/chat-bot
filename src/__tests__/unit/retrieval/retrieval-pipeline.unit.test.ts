import { readFileSync } from 'node:fs';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { createChatPipeline } from '../../../lib/core/pipeline.js';
import { readChatSession } from '../../../lib/core/session-token.js';
import { createSignedHistory } from '../../../lib/core/signed-history.js';
import type {
	ChatContext,
	ChatEvent,
	ChatPipelineConfig,
	GenerateInput,
	GenerateResult
} from '../../../lib/core/types.js';
import * as providers from '../../../lib/providers/index.js';
import {
	buildAnswerCacheKey,
	createCloudflareAnswerCache,
	createMemoryAnswerCache,
	withAnswerCache
} from '../../../lib/retrieval/answer-cache.js';
import { createBm25Retriever, tokenize } from '../../../lib/retrieval/bm25.js';
import { fitHitsToBudget } from '../../../lib/retrieval/budget.js';
import { createFaqMatcher, withFaqShortCircuit } from '../../../lib/retrieval/faq.js';
import * as retrieval from '../../../lib/retrieval/index.js';
import { createRetrieveHook, hitsToDocuments } from '../../../lib/retrieval/pipeline.js';
import {
	createKnowledgeRetriever,
	loadKnowledgeChunks,
	markdownFilesSource,
	markdownSource
} from '../../../lib/retrieval/sources.js';
import type {
	AnswerCacheEventKind,
	AnswerCacheKeyInput,
	AnswerCacheOperation,
	AnswerCacheOptions,
	Bm25FieldBoosts,
	Bm25Options,
	Bm25Retriever,
	Bm25SynonymScope,
	BudgetOptions,
	BudgetedHits,
	ChunkOptions,
	CloudflareAnswerCacheOptions,
	FaqMatch,
	FaqMatcher,
	FaqMatcherOptions,
	FaqShortCircuitOptions,
	GenerateFunction,
	KnowledgeRetrieverOptions,
	LoadKnowledgeOptions,
	MarkdownFilesSourceOptions,
	MarkdownSourceOptions,
	MemoryAnswerCache,
	MemoryAnswerCacheOptions,
	RetrievalHit,
	RetrieveHook,
	RetrieveHookOptions,
	Retriever,
	TokenizeOptions
} from '../../../lib/retrieval/types.js';
import * as server from '../../../lib/server.js';

const CTX: ChatContext = { userId: 'user-1', clientId: '192.0.2.1' };
const SECRET = 'retrieval-test-secret-0123456789';
const NOW = Date.UTC(2026, 11, 19, 12, 0, 0);

const RUNTIME_NAMES = [
	'chunkMarkdown',
	'chunkDocuments',
	'createBm25Retriever',
	'tokenize',
	'DEFAULT_BM25_K1',
	'DEFAULT_BM25_B',
	'fitHitsToBudget',
	'DEFAULT_CONTEXT_MAX_CHARS',
	'DEFAULT_CONTEXT_MAX_CHUNKS',
	'computeCorpusVersion',
	'memorySource',
	'markdownSource',
	'markdownFilesSource',
	'loadKnowledgeChunks',
	'createKnowledgeRetriever',
	'normalizeQuestion',
	'buildAnswerCacheKey',
	'createMemoryAnswerCache',
	'createCloudflareAnswerCache',
	'withAnswerCache',
	'createFaqMatcher',
	'withFaqShortCircuit',
	'createRetrieveHook',
	'hitsToDocuments'
];

function hit(id: string, text: string, extra: Partial<RetrievalHit> = {}): RetrievalHit {
	return {
		id,
		documentId: id.split('#')[0] ?? id,
		title: 'Doc',
		headings: [],
		text,
		score: 1,
		...extra
	};
}

function stubRetriever(hits: RetrievalHit[]) {
	const retrieve = vi.fn(async () => hits);
	const retriever: Retriever = { name: 'stub', retrieve };
	return { retriever, retrieve };
}

const FILES = {
	'billing.md': '# Billing\n## Cancel a plan\nOpen billing and press cancel to stop your plan.',
	'hours.md': '# Opening hours\nWe open nine to five on weekdays.'
};

describe('hitsToDocuments', () => {
	it('given hits, when mapped, then the text becomes content and the title carries the heading path', () => {
		const docs = hitsToDocuments([
			hit('a#0', 'body', {
				title: 'Billing',
				headings: ['Plans', 'Cancel'],
				url: 'https://x.test/a',
				score: 3.5
			}),
			hit('b#0', 'other', { title: 'Hours' }),
			hit('c#0', 'third', { title: '' })
		]);

		expect(docs).toStrictEqual([
			{
				id: 'a#0',
				content: 'body',
				title: 'Billing > Plans > Cancel',
				url: 'https://x.test/a',
				score: 3.5
			},
			{ id: 'b#0', content: 'other', title: 'Hours', score: 1 },
			{ id: 'c#0', content: 'third', score: 1 }
		]);
	});
});

describe('hitsToDocuments heading paths', () => {
	it('given an empty title with headings, when mapped, then the title is the heading path with no leading separator', () => {
		const docs = hitsToDocuments([
			hit('a#0', 'body', { title: '', headings: ['Plans', 'Cancel'] })
		]);

		expect(docs[0]?.title).toBe('Plans > Cancel');
	});
});

describe('createRetrieveHook', () => {
	it('given a retriever, when the pipeline asks, then the query reaches it with the limit and the hits come back as documents', async () => {
		const { retriever, retrieve } = stubRetriever([hit('a#0', 'one'), hit('b#0', 'two')]);
		const hook = createRetrieveHook(retriever, { limit: 3 });

		const docs = await hook({ query: 'how do I cancel', history: [], ctx: CTX });

		expect(retrieve).toHaveBeenCalledWith('how do I cancel', { limit: 3 });
		expect(docs.map((doc) => doc.id)).toStrictEqual(['a#0', 'b#0']);
		await createRetrieveHook(retriever)({ query: 'q', history: [], ctx: CTX });
		expect(retrieve).toHaveBeenLastCalledWith('q', {});
	});

	it('given a budget, when hits are too long, then they are fitted before they reach the documents', async () => {
		const { retriever } = stubRetriever([hit('a#0', 'x'.repeat(50)), hit('b#0', 'y'.repeat(50))]);
		const hook = createRetrieveHook(retriever, { budget: { maxChars: 60 } });

		const docs = await hook({ query: 'q', history: [], ctx: CTX });

		expect(docs).toHaveLength(1);
		expect(docs[0]?.content).toBe('x'.repeat(50));
	});

	it('given a minimum score, when hits score lower, then they are left out', async () => {
		const { retriever } = stubRetriever([
			hit('a#0', 'one', { score: 2 }),
			hit('b#0', 'two', { score: 0.4 })
		]);
		const hook = createRetrieveHook(retriever, { minScore: 1 });

		const docs = await hook({ query: 'q', history: [], ctx: CTX });

		expect(docs.map((doc) => doc.id)).toStrictEqual(['a#0']);
	});

	it('given a hit scoring exactly the minimum, when filtered, then it is kept', async () => {
		const { retriever } = stubRetriever([
			hit('a#0', 'one', { score: 1 }),
			hit('b#0', 'two', { score: 0.99 })
		]);
		const hook = createRetrieveHook(retriever, { minScore: 1 });

		const docs = await hook({ query: 'q', history: [], ctx: CTX });

		expect(docs.map((doc) => doc.id)).toStrictEqual(['a#0']);
	});

	it('given a query hook, when it rewrites the question from the history, then the retriever gets the rewritten text and an empty rewrite skips retrieval', async () => {
		const { retriever, retrieve } = stubRetriever([hit('a#0', 'one')]);
		const history = [
			{ role: 'user' as const, content: 'tell me about plans' },
			{ role: 'assistant' as const, content: 'sure' }
		];
		const hook = createRetrieveHook(retriever, {
			query: ({ query, history: turns }) => `${turns[0]?.content ?? ''} ${query}`.trim()
		});

		await hook({ query: 'and the price', history, ctx: CTX });
		expect(retrieve).toHaveBeenCalledWith('tell me about plans and the price', {});

		const silent = createRetrieveHook(retriever, { query: () => '   ' });
		retrieve.mockClear();
		expect(await silent({ query: 'q', history: [], ctx: CTX })).toStrictEqual([]);
		expect(retrieve).not.toHaveBeenCalled();
	});

	it('given a retriever that returns malformed hits, when asked, then the hook throws a TypeError', async () => {
		const { retriever } = stubRetriever([{ id: 1 } as unknown as RetrievalHit]);

		await expect(
			createRetrieveHook(retriever)({ query: 'q', history: [], ctx: CTX })
		).rejects.toBeInstanceOf(TypeError);
	});

	it('given bad options, when created, then it throws a TypeError', () => {
		const { retriever } = stubRetriever([]);

		expect(() => createRetrieveHook({} as unknown as Retriever)).toThrow(TypeError);
		expect(() => createRetrieveHook(retriever, { limit: 0 })).toThrow(TypeError);
		expect(() => createRetrieveHook(retriever, { minScore: Number.NaN })).toThrow(TypeError);
		expect(() => createRetrieveHook(retriever, { budget: { maxChars: -1 } })).toThrow(TypeError);
	});

	it('given the hook, when typed, then it fits the pipeline retrieve slot', () => {
		const { retriever } = stubRetriever([]);

		const hook = createRetrieveHook(retriever);

		expectTypeOf(hook).toEqualTypeOf<NonNullable<ChatPipelineConfig['retrieve']>>();
		expect(typeof hook).toBe('function');
	});
});

describe('retrieval inside the chat pipeline', () => {
	async function pipelineWith(options: { session?: boolean; events?: ChatEvent[] } = {}) {
		const retriever = await createKnowledgeRetriever(markdownFilesSource(FILES));
		const generate = vi.fn(async (input: GenerateInput): Promise<GenerateResult> => ({
			text: `reply for ${input.documents.map((doc) => doc.id).join(',') || 'nothing'}`
		}));
		const events = options.events;
		const pipeline = createChatPipeline({
			generate,
			retrieve: createRetrieveHook(retriever, { limit: 2 }),
			now: () => NOW,
			...(options.session ? { session: { secret: SECRET } } : {}),
			...(events ? { onEvent: (event: ChatEvent) => void events.push(event) } : {})
		});
		return { pipeline, generate, retriever };
	}

	it('given a question about cancelling, when the pipeline runs, then the retrieved chunk reaches generate and the result with its heading path', async () => {
		const events: ChatEvent[] = [];
		const { pipeline, generate } = await pipelineWith({ events });

		const result = await pipeline.handle({ body: { message: 'how do I cancel my plan' } }, CTX);

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(generate.mock.calls[0]?.[0].documents[0]).toMatchObject({
			id: 'billing#0',
			content: 'Open billing and press cancel to stop your plan.',
			title: 'Billing > Billing > Cancel a plan'
		});
		expect(result.documents.map((doc) => doc.id)).toStrictEqual(['billing#0']);
		expect(result.reply).toBe('reply for billing#0');
		const completed = events.find((event) => event.kind === 'completed');
		expect(completed?.counts.documents).toBe(1);
		expect(completed?.timings.retrieve).toBeDefined();
	});

	it('given a question nothing matches, when the pipeline runs, then generate gets no documents', async () => {
		const { pipeline, generate } = await pipelineWith();

		const result = await pipeline.handle({ body: { message: 'zebra quartz' } }, CTX);

		expect(result.ok && result.documents).toStrictEqual([]);
		expect(generate.mock.calls[0]?.[0].documents).toStrictEqual([]);
	});

	it('given a retriever that fails, when the pipeline runs, then it answers CHAT_UNAVAILABLE at the retrieve stage and never generates', async () => {
		const generate = vi.fn(async (): Promise<GenerateResult> => ({ text: 'x' }));
		const failing: Retriever = {
			name: 'failing',
			retrieve: async () => {
				throw new Error('index offline');
			}
		};
		const pipeline = createChatPipeline({ generate, retrieve: createRetrieveHook(failing) });

		const result = await pipeline.handle({ body: { message: 'hello there' } }, CTX);

		expect(result).toMatchObject({ ok: false, code: 'CHAT_UNAVAILABLE', stage: 'retrieve' });
		expect(generate).not.toHaveBeenCalled();
	});

	it('given concurrent identical questions, when the pipeline runs, then each gets the same documents', async () => {
		const { pipeline } = await pipelineWith();

		const results = await Promise.all(
			Array.from({ length: 6 }, () => pipeline.handle({ body: { message: 'cancel my plan' } }, CTX))
		);

		for (const result of results) {
			expect(result.ok && result.documents.map((doc) => doc.id)).toStrictEqual(['billing#0']);
		}
	});

	it('given signed history, when retrieval is wired, then the turns have the same wire format, carry no documents and verify on the next request', async () => {
		const { pipeline, generate } = await pipelineWith({ session: true });
		const plain = createChatPipeline({
			generate: async () => ({ text: 'plain reply' }),
			now: () => NOW,
			session: { secret: SECRET }
		});

		const first = await pipeline.handle({ body: { message: 'how do I cancel my plan' } }, CTX);
		const baseline = await plain.handle({ body: { message: 'how do I cancel my plan' } }, CTX);

		expect(first.ok && baseline.ok).toBe(true);
		if (!first.ok || !baseline.ok) return;
		expect(first.turns?.map((turn) => Object.keys(turn))).toStrictEqual(
			baseline.turns?.map((turn) => Object.keys(turn))
		);
		expect(JSON.stringify(first.turns)).not.toContain('Open billing');
		const session = await readChatSession(first.sessionToken, CTX.userId, SECRET, NOW);
		expect(session).not.toBeNull();
		const verified = await createSignedHistory(
			{ sessionId: session?.sessionId ?? '' },
			SECRET
		).verify(first.turns);
		expect(verified.turns).toHaveLength(2);

		const second = await pipeline.handle(
			{
				body: {
					message: 'weekdays hours',
					history: first.turns,
					sessionToken: first.sessionToken
				}
			},
			CTX
		);

		expect(second.ok).toBe(true);
		expect(generate.mock.calls[1]?.[0].history).toHaveLength(2);
		expect(generate.mock.calls[1]?.[0].documents[0]?.id).toBe('hours#0');
	});

	it('given an FAQ entry and the answer cache around the provider, when the same questions repeat, then the provider is called only for the unmatched question and only once', async () => {
		const provider = vi.fn(async (input: GenerateInput): Promise<GenerateResult> => ({
			text: `model saw ${input.documents.length} docs`
		}));
		const retriever = await createKnowledgeRetriever(markdownFilesSource(FILES));
		const generate = withFaqShortCircuit(
			withAnswerCache(provider, {
				cache: createMemoryAnswerCache(),
				ttlMs: 60_000,
				corpusVersion: () => retriever.version(),
				configVersion: 'prompt-1'
			}),
			createFaqMatcher([
				{ id: 'cancel', question: 'How do I cancel my plan?', answer: 'Press cancel in billing.' }
			])
		);
		const pipeline = createChatPipeline({
			generate,
			retrieve: createRetrieveHook(retriever),
			now: () => NOW
		});

		const faq = await pipeline.handle({ body: { message: 'how do i cancel my plan' } }, CTX);
		const open1 = await pipeline.handle({ body: { message: 'weekdays hours' } }, CTX);
		const open2 = await pipeline.handle({ body: { message: 'Weekdays hours?' } }, CTX);

		expect(faq.ok && faq.reply).toBe('Press cancel in billing.');
		expect(open1.ok && open1.reply).toBe('model saw 1 docs');
		expect(open2.ok && open2.reply).toBe('model saw 1 docs');
		expect(provider).toHaveBeenCalledTimes(1);
	});

	it('given a corpus edit, when the retriever is rebuilt, then the cache key changes and the old answer is not served', async () => {
		const cache = createMemoryAnswerCache();
		const provider = vi.fn(async (): Promise<GenerateResult> => ({ text: 'answer' }));
		const build = async (files: Record<string, string>) => {
			const retriever = await createKnowledgeRetriever(markdownFilesSource(files));
			return withAnswerCache(provider, {
				cache,
				ttlMs: 60_000,
				corpusVersion: () => retriever.version()
			});
		};
		const input: GenerateInput = {
			messages: [{ role: 'user', content: 'opening hours' }],
			userMessage: 'opening hours',
			history: [],
			documents: [],
			ctx: CTX
		};

		const before = await build(FILES);
		await before(input);
		await before(input);
		const after = await build({ ...FILES, 'hours.md': '# Opening hours\nWe open at ten.' });
		await after(input);

		expect(provider).toHaveBeenCalledTimes(2);
	});

	it('given the BM25 retriever directly, when used as a Retriever, then it fits the hook with no adapter', async () => {
		const retriever = createBm25Retriever([
			{ id: 'a#0', documentId: 'a', title: 'A', headings: [], text: 'zebra crossing' }
		]);

		const docs = await createRetrieveHook(retriever)({ query: 'zebra', history: [], ctx: CTX });

		expect(docs.map((doc) => doc.id)).toStrictEqual(['a#0']);
	});
});

describe('retrieval entries and package exports', () => {
	it('given the retrieval entry, when its runtime exports are listed, then exactly the documented names are exported', () => {
		const names = Object.keys(retrieval);

		for (const name of RUNTIME_NAMES) {
			expect(typeof (retrieval as Record<string, unknown>)[name], name).not.toBe('undefined');
		}
		expect([...names].sort()).toStrictEqual([...RUNTIME_NAMES].sort());
	});

	it('given the server entry, when its exports are listed, then every retrieval name is the same value and the legacy, core and provider names stay', () => {
		const entry = server as Record<string, unknown>;

		for (const name of RUNTIME_NAMES) {
			expect(entry[name], name).toBe((retrieval as Record<string, unknown>)[name]);
		}
		for (const name of [
			'createChatHandler',
			'createSupabaseRateLimiter',
			'detectPromptInjection',
			'sanitizeMessage',
			'buildSystemPrompt',
			'createChatPipeline',
			'createSvelteKitChatHandler'
		]) {
			expect(typeof entry[name], name).toBe('function');
		}
		for (const name of Object.keys(providers)) {
			expect(entry[name], name).toBe((providers as Record<string, unknown>)[name]);
		}
	});

	it('given package.json, when its exports map is read, then ./retrieval points at the packaged files and the earlier entries stay', () => {
		const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as {
			exports: Record<string, Record<string, string>>;
		};

		expect(pkg.exports['./retrieval']).toEqual({
			types: './dist/retrieval/index.d.ts',
			default: './dist/retrieval/index.js'
		});
		expect(Object.keys(pkg.exports)).toEqual(
			expect.arrayContaining(['.', './server', './core', './providers', './sveltekit'])
		);
	});

	it('given the public types, when imported from the server entry, then they resolve with their documented shapes', () => {
		expectTypeOf<server.RetrievalHit>().toHaveProperty('score').toEqualTypeOf<number>();
		expectTypeOf<server.AnswerCache>().toHaveProperty('get');
		expectTypeOf<server.Retriever>().toHaveProperty('retrieve');
		expectTypeOf<server.KnowledgeSource>().toHaveProperty('load');
		expect(typeof server.createRetrieveHook).toBe('function');
	});

	it('given options typed with the public types, when passed to the entry functions, then they are accepted and applied end to end', async () => {
		const chunking: ChunkOptions = { maxChunkChars: 60, overlapChars: 0 };
		const tokenizing: TokenizeOptions = { stopwords: ['the'], foldDiacritics: true };
		const boosts: Bm25FieldBoosts = { title: 3, headings: 2, body: 1 };
		const scope: Bm25SynonymScope = 'query';
		const bm25: Bm25Options = {
			k1: 1.2,
			b: 0.75,
			stopwords: ['the'],
			synonyms: { bayad: ['payment'] },
			synonymScope: scope,
			fieldBoosts: boosts,
			maxLimit: 10
		};
		const filesOptions: MarkdownFilesSourceOptions = {
			urlFor: (path) => `https://help.test/${path}`
		};
		const singleOptions: MarkdownSourceOptions = { title: 'Single' };
		const loadOptions: LoadKnowledgeOptions = { chunk: chunking };
		const retrieverOptions: KnowledgeRetrieverOptions = { chunk: chunking, bm25 };

		const single = await loadKnowledgeChunks(
			markdownSource('one', 'text', singleOptions),
			loadOptions
		);
		const retriever: Bm25Retriever = await createKnowledgeRetriever(
			markdownFilesSource(
				{ 'pay.md': '# Billing\nPayment is monthly by card.', 'x.md': 'other words' },
				filesOptions
			),
			retrieverOptions
		);
		const hits = await retriever.retrieve('bayad');
		const budget: BudgetOptions = { maxChars: 20, maxChunks: 2 };
		const fitted: BudgetedHits = fitHitsToBudget(hits, budget);

		expect(tokenize('The Café', tokenizing)).toStrictEqual(['cafe']);
		expect(single[0]?.title).toBe('Single');
		expect(hits[0]?.url).toBe('https://help.test/pay.md');
		expect(fitted.hits).toHaveLength(1);
		expect(fitted.usedChars).toBeLessThanOrEqual(20);

		const memoryOptions: MemoryAnswerCacheOptions = { maxEntries: 5, now: () => NOW };
		const memory: MemoryAnswerCache = createMemoryAnswerCache(memoryOptions);
		const edgeOptions: CloudflareAnswerCacheOptions = {
			cache: { match: async () => undefined, put: async () => undefined },
			keyBase: 'https://cache.example.test/a'
		};
		const edge = createCloudflareAnswerCache(edgeOptions);
		const keyInput: AnswerCacheKeyInput = {
			question: 'How?',
			corpusVersion: 'c',
			configVersion: 'p'
		};
		const kind: AnswerCacheEventKind = 'hit';
		const operation: AnswerCacheOperation = 'get';
		const seen: Array<[AnswerCacheEventKind, AnswerCacheOperation | undefined]> = [];
		const cacheOptions: AnswerCacheOptions = {
			cache: memory,
			ttlMs: 1000,
			corpusVersion: 'c',
			onEvent: (event) => {
				seen.push([event.kind, event.op]);
			}
		};
		const inner: GenerateFunction = async () => ({ text: 'inner answer' });
		const cached = withAnswerCache(inner, cacheOptions);
		const turn: GenerateInput = {
			messages: [{ role: 'user', content: 'How?' }],
			userMessage: 'How?',
			history: [],
			documents: [],
			ctx: CTX
		};
		await cached(turn);
		await cached(turn);

		expect(await edge.get('missing')).toBeUndefined();
		expect(await buildAnswerCacheKey(keyInput)).toMatch(/^answer\//);
		expect([kind, operation]).toStrictEqual(['hit', 'get']);
		expect(seen.map(([name]) => name)).toStrictEqual(['miss', 'stored', 'hit']);

		const faqOptions: FaqMatcherOptions = { threshold: 0.5 };
		const matcher: FaqMatcher = createFaqMatcher(
			[{ id: 'how', question: 'How do I pay', answer: 'By card.' }],
			faqOptions
		);
		const match: FaqMatch | null = matcher('how pay');
		const shortOptions: FaqShortCircuitOptions = { onEvent: () => undefined };
		const shortCircuit = withFaqShortCircuit(cached, matcher, shortOptions);

		expect(match).toMatchObject({ id: 'how', exact: false });
		expect((await shortCircuit({ ...turn, userMessage: 'how pay' })).text).toBe('By card.');

		const hookOptions: RetrieveHookOptions = { limit: 2, minScore: 0, budget };
		const hook: RetrieveHook = createRetrieveHook(retriever, hookOptions);
		expect((await hook({ query: 'bayad', history: [], ctx: CTX })).length).toBe(1);
	});
});
