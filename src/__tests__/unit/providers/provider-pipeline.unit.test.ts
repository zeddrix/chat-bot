import { readFileSync } from 'node:fs';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { createChatPipeline } from '../../../lib/core/pipeline.js';
import type { ChatContext, ChatPipelineResult, GenerateInput } from '../../../lib/core/types.js';
import * as providers from '../../../lib/providers/index.js';
import { ProviderError } from '../../../lib/providers/errors.js';
import { generateWithProvider } from '../../../lib/providers/generate.js';
import { openAICompatible } from '../../../lib/providers/openai-compatible.js';
import { createMemoryKeyStateStore } from '../../../lib/providers/keyring.js';
import type {
	AnthropicEffort,
	AnthropicFallbacks,
	AnthropicOptions,
	ChatProvider,
	KeyHeadroom,
	KeyState,
	KeyringOptions,
	OpenAICompatibleOptions,
	ProviderAttemptOutcome,
	ProviderErrorCode,
	ProviderErrorDetails,
	ProviderEventKind,
	ProviderGenerateOptions,
	ProviderKey,
	ProviderRequest,
	ProviderResult,
	RateLimitObservation
} from '../../../lib/providers/types.js';
import * as server from '../../../lib/server.js';

const NOW = Date.UTC(2026, 11, 19, 11, 0, 0);
const CTX: ChatContext = { userId: 'user-9', clientId: '192.0.2.4' };

function fakeProvider(result: Partial<ProviderResult> = {}) {
	const requests: ProviderRequest[] = [];
	const provider: ChatProvider = {
		name: 'fake',
		generate: vi.fn(async (request: ProviderRequest) => {
			requests.push(request);
			return { text: 'provider reply', provider: 'fake', model: 'm', ...result };
		})
	};
	return { provider, requests };
}

function input(overrides: Partial<GenerateInput> = {}): GenerateInput {
	return {
		messages: [
			{ role: 'user', content: 'earlier' },
			{ role: 'assistant', content: 'answer' },
			{ role: 'user', content: 'now' }
		],
		userMessage: 'now',
		history: [
			{ role: 'user', content: 'earlier' },
			{ role: 'assistant', content: 'answer' }
		],
		documents: [{ id: 'doc-1', content: 'Doc text' }],
		ctx: CTX,
		...overrides
	};
}

function ok(result: ChatPipelineResult) {
	if (!result.ok) throw new Error(`expected success, got ${result.code} at ${result.stage}`);
	return result;
}

describe('generateWithProvider', () => {
	it('given a provider and a fixed system prompt, when the generate step runs, then the provider gets the system prompt and all turns and its text and token counts come back', async () => {
		const { provider, requests } = fakeProvider({ inputTokens: 30, outputTokens: 6 });
		const generate = generateWithProvider(provider, { system: 'Fixed prompt.', maxTokens: 256 });

		const result = await generate(input());

		expect(requests).toStrictEqual([
			{
				system: 'Fixed prompt.',
				maxTokens: 256,
				messages: input().messages
			}
		]);
		expect(result).toStrictEqual({ text: 'provider reply', inputTokens: 30, outputTokens: 6 });
	});

	it('given a system prompt builder and no options, when the generate step runs, then the builder sees the documents and an absent prompt is left out', async () => {
		const { provider, requests } = fakeProvider();
		const builder = vi.fn((given: GenerateInput) => `Docs: ${given.documents.map((d) => d.id)}`);

		await generateWithProvider(provider, { system: builder })(input());
		const plain = await generateWithProvider(provider)(input());

		expect(builder).toHaveBeenCalledWith(input());
		expect(requests[0].system).toBe('Docs: doc-1');
		expect(requests[1]).toStrictEqual({ messages: input().messages });
		expect(plain).toStrictEqual({ text: 'provider reply' });
	});
});

describe('providers in the chat pipeline', () => {
	it('given an OpenAI-compatible provider and a session secret, when a conversation runs, then the provider receives system, history and message and the signed turns keep chaining', async () => {
		const bodies: Array<{ messages: Array<{ role: string; content: string }> }> = [];
		const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
			bodies.push(JSON.parse(String(init?.body)));
			return new Response(
				JSON.stringify({ choices: [{ message: { content: `answer ${bodies.length}` } }] }),
				{ status: 200 }
			);
		});
		const pipeline = createChatPipeline({
			generate: generateWithProvider(
				openAICompatible({ keys: ['gsk_a'], fetch: fetch as unknown as typeof globalThis.fetch }),
				{ system: 'Fixed prompt.' }
			),
			session: { secret: 'provider-pipeline-secret' },
			now: () => NOW
		});

		const first = ok(await pipeline.handle({ body: { message: 'first question' } }, CTX));
		const second = ok(
			await pipeline.handle(
				{
					body: {
						message: 'second question',
						sessionToken: first.sessionToken,
						history: first.turns
					}
				},
				CTX
			)
		);

		expect(first.reply).toBe('answer 1');
		expect(second.reply).toBe('answer 2');
		expect(bodies[1].messages).toStrictEqual([
			{ role: 'system', content: 'Fixed prompt.' },
			{ role: 'user', content: 'first question' },
			{ role: 'assistant', content: 'answer 1' },
			{ role: 'user', content: 'second question' }
		]);
		expect(second.turns?.map((t) => [t.role, t.seq])).toEqual([
			['user', 2],
			['assistant', 3]
		]);
		expect(second.turns?.[0].prev).toBe(first.turns?.[1].sig);
	});

	it('given the provider fails, when a message is handled, then the pipeline fails CHAT_UNAVAILABLE at generate with the provider error as cause', async () => {
		const failing: ChatProvider = {
			name: 'down',
			generate: async () => {
				throw new ProviderError('RATE_LIMITED', 'down', { retryAfterMs: 4000 });
			}
		};
		const pipeline = createChatPipeline({
			generate: generateWithProvider(failing),
			now: () => NOW
		});

		const result = await pipeline.handle({ body: { message: 'hello' } }, CTX);

		expect(result).toMatchObject({ ok: false, code: 'CHAT_UNAVAILABLE', stage: 'generate' });
		const cause = (result as { cause?: unknown }).cause;
		expect(cause).toBeInstanceOf(ProviderError);
		expect(cause).toMatchObject({ code: 'RATE_LIMITED', provider: 'down', retryAfterMs: 4000 });
	});
});

describe('provider exports', () => {
	const RUNTIME = [
		'openAICompatible',
		'anthropic',
		'createKeyring',
		'createMemoryKeyStateStore',
		'parseRateLimitHeaders',
		'generateWithProvider',
		'ProviderError'
	];

	it('given the providers entry, when its runtime exports are listed, then the providers, keyring, adapter, error and defaults exist and the server entry re-exports them', () => {
		const entry = providers as Record<string, unknown>;
		for (const name of RUNTIME) {
			expect(typeof entry[name], name).toBe('function');
			expect((server as Record<string, unknown>)[name], name).toBe(entry[name]);
		}
		expect(entry.GROQ_BASE_URL).toBe('https://api.groq.com/openai/v1');
		expect(entry.DEFAULT_OPENAI_COMPATIBLE_TEMPERATURE).toBe(0.2);
		expect(entry.DEFAULT_ANTHROPIC_MODEL).toBe('claude-opus-5-5');
		for (const legacy of ['createChatHandler', 'buildSystemPrompt', 'sanitizeMessage']) {
			expect(typeof (server as Record<string, unknown>)[legacy], legacy).toBe('function');
		}
	});

	it('given package.json, when read, then a providers entry points at the packaged files and the Anthropic SDK is an optional peer dependency', () => {
		const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as {
			exports: Record<string, Record<string, string>>;
			peerDependencies: Record<string, string>;
			peerDependenciesMeta: Record<string, { optional?: boolean }>;
			dependencies?: Record<string, string>;
		};

		expect(pkg.exports['./providers']).toEqual({
			types: './dist/providers/index.d.ts',
			default: './dist/providers/index.js'
		});
		expect(pkg.peerDependencies['@anthropic-ai/sdk']).toBeTypeOf('string');
		expect(pkg.peerDependenciesMeta['@anthropic-ai/sdk']).toEqual({ optional: true });
		expect(pkg.dependencies?.['@anthropic-ai/sdk']).toBeUndefined();
	});

	it('given the option, key-state and event types, when composed into configs and stored, then they carry the documented fields', async () => {
		const store = createMemoryKeyStateStore(() => NOW);
		const key: ProviderKey = { key: 'gsk_a', group: 'org-1' };
		const keyring: KeyringOptions = {
			store,
			now: () => NOW,
			minRemainingRequests: 2,
			minRemainingTokens: 100,
			stateTtlMs: 60000,
			defaultCooldownMs: 10000,
			invalidKeyCooldownMs: 600000
		};
		const openai: OpenAICompatibleOptions = {
			name: 'groq',
			keys: [key, 'gsk_b'],
			models: ['m1', 'm2'],
			temperature: 0.2,
			maxTokens: 500,
			timeoutMs: 12000,
			maxAttempts: 4,
			headers: { 'x-extra': '1' },
			keyring
		};
		const effort: AnthropicEffort = 'low';
		const fallbacks: AnthropicFallbacks = 'default';
		const claude: AnthropicOptions = {
			model: 'claude-opus-5-5',
			effort,
			fallbacks,
			maxTokens: 1024
		};
		const generateOptions: ProviderGenerateOptions = { system: 'S', maxTokens: 100 };
		const state: KeyState = {
			remainingRequests: 3,
			remainingTokens: 900,
			resetRequestsAt: NOW + 1000,
			resetTokensAt: NOW + 2000,
			coolUntil: NOW + 3000,
			observedAt: NOW
		};
		const headroom: KeyHeadroom = { keyIndex: 0, remainingRequests: 3, cooldownMs: 3000 };
		const observation: RateLimitObservation = { remainingRequests: 3, retryAfterMs: 1000 };
		const details: ProviderErrorDetails = { status: 429, retryAfterMs: 1000, category: 'c' };
		const code: ProviderErrorCode = 'TIMEOUT';
		const outcome: ProviderAttemptOutcome = 'rate_limited';
		const kind: ProviderEventKind = 'exhausted';

		await store.set('org-1', state, 5000);

		expect(await store.get('org-1')).toStrictEqual(state);
		expect(openai.keys).toEqual([{ key: 'gsk_a', group: 'org-1' }, 'gsk_b']);
		expect([claude.effort, claude.fallbacks, generateOptions.system]).toEqual([
			'low',
			'default',
			'S'
		]);
		expect([headroom.cooldownMs, observation.retryAfterMs, details.status]).toEqual([
			3000, 1000, 429
		]);
		expect(new ProviderError(code, 'p', details)).toMatchObject({ code, status: 429 });
		expect([outcome, kind]).toEqual(['rate_limited', 'exhausted']);
		expectTypeOf<AnthropicEffort>().toEqualTypeOf<'low' | 'medium' | 'high' | 'xhigh' | 'max'>();
		expectTypeOf<AnthropicFallbacks>().toEqualTypeOf<'default' | Array<{ model: string }> | null>();
		expectTypeOf<ProviderEventKind>().toEqualTypeOf<'attempt' | 'exhausted' | 'skipped'>();
	});

	it('given the provider types, when composed, then a provider is a named object with a generate method taking turns and returning text', async () => {
		const { provider } = fakeProvider();
		const request: ProviderRequest = { messages: [{ role: 'user', content: 'hi' }] };
		expect(provider.name).toBe('fake');
		expect(await provider.generate(request)).toMatchObject({ text: 'provider reply' });
		expectTypeOf<ChatProvider['name']>().toBeString();
		expectTypeOf<ChatProvider['generate']>().parameter(0).toMatchTypeOf<ProviderRequest>();
		expectTypeOf<ProviderRequest['messages']>().toEqualTypeOf<
			Array<{ role: 'user' | 'assistant'; content: string }>
		>();
		expectTypeOf<ReturnType<ChatProvider['generate']>>().resolves.toHaveProperty('text');
		expectTypeOf<ProviderError['code']>().toEqualTypeOf<
			| 'RATE_LIMITED'
			| 'TIMEOUT'
			| 'UNAVAILABLE'
			| 'BAD_REQUEST'
			| 'UNAUTHORIZED'
			| 'REFUSED'
			| 'ABORTED'
			| 'SDK_MISSING'
			| 'SKIPPED'
		>();
	});
});
