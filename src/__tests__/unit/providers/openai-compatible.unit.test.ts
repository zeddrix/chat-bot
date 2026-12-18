import { describe, expect, it, vi } from 'vitest';
import { ProviderError } from '../../../lib/providers/errors.js';
import { createMemoryKeyStateStore } from '../../../lib/providers/keyring.js';
import {
	DEFAULT_OPENAI_COMPATIBLE_TEMPERATURE,
	GROQ_BASE_URL,
	openAICompatible
} from '../../../lib/providers/openai-compatible.js';
import type {
	ChatProvider,
	KeyStateStore,
	ProviderEvent,
	ProviderRequest,
	ProviderResult
} from '../../../lib/providers/types.js';

const T0 = Date.UTC(2026, 11, 19, 9, 0, 0);
const PRIMARY = 'llama-3.3-70b-versatile';
const FALLBACK = 'llama-3.1-8b-instant';
const ONE_LEFT = {
	'x-ratelimit-remaining-requests': '1',
	'x-ratelimit-reset-requests': '60s'
};
const REQUEST: ProviderRequest = {
	system: 'You answer support questions.',
	messages: [
		{ role: 'user', content: 'How do I reset my password?' },
		{ role: 'assistant', content: 'Open settings.' },
		{ role: 'user', content: 'Where are settings?' }
	]
};

type Reply =
	{ status: number; body?: unknown; headers?: Record<string, string> } | 'hang' | 'network';

interface Call {
	url: string;
	model: string;
	authorization: string | null;
	headers: Headers;
	body: string;
}

function completion(text: string, usage = { prompt_tokens: 21, completion_tokens: 8 }) {
	return { choices: [{ message: { role: 'assistant', content: text } }], usage };
}

function fakeFetch(script: Reply[] | ((call: Call) => Reply)) {
	const calls: Call[] = [];
	const queue = Array.isArray(script) ? [...script] : null;
	const fn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
		const headers = new Headers(init?.headers);
		const body = String(init?.body ?? '');
		const call: Call = {
			url: String(input),
			model: (JSON.parse(body) as { model: string }).model,
			authorization: headers.get('authorization'),
			headers,
			body
		};
		calls.push(call);
		const reply = queue ? queue.shift() : (script as (call: Call) => Reply)(call);
		if (!reply) throw new Error('fake fetch script exhausted');
		if (reply === 'network') throw new TypeError('fetch failed');
		if (reply === 'hang') {
			return new Promise<Response>((_, reject) => {
				init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
			});
		}
		return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), {
			status: reply.status,
			headers: reply.headers
		});
	});
	return { fetch: fn as unknown as typeof fetch, calls };
}

function events() {
	const list: ProviderEvent[] = [];
	return { list, onEvent: (event: ProviderEvent) => void list.push(event) };
}

async function rejection(promise: Promise<unknown>): Promise<ProviderError> {
	try {
		await promise;
	} catch (error) {
		expect(error).toBeInstanceOf(ProviderError);
		return error as ProviderError;
	}
	throw new Error('expected the provider to reject');
}

type Settled = { ok: true; value: ProviderResult } | { ok: false; error: unknown };

function settle(promise: Promise<ProviderResult>): Promise<Settled> {
	return promise.then(
		(value) => ({ ok: true as const, value }),
		(error: unknown) => ({ ok: false as const, error })
	);
}

async function within<T>(promise: Promise<T>, ms = 2000): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadlock = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error('deadlock: did not settle')), ms);
	});
	try {
		return await Promise.race([promise, deadlock]);
	} finally {
		clearTimeout(timer);
	}
}

describe('openAICompatible request shape', () => {
	it('given Groq defaults, when generating, then it posts the system prompt and turns to Groq with temperature 0.2, max tokens and no streaming and returns the text and usage', async () => {
		const { fetch, calls } = fakeFetch([{ status: 200, body: completion('Tap Settings.') }]);
		const provider = openAICompatible({ keys: ['gsk_one'], fetch, now: () => T0 });

		const result = await provider.generate(REQUEST);

		expect(GROQ_BASE_URL).toBe('https://api.groq.com/openai/v1');
		expect(DEFAULT_OPENAI_COMPATIBLE_TEMPERATURE).toBe(0.2);
		expect(provider.name).toBe('groq');
		expect(calls).toHaveLength(1);
		expect(calls[0].url).toBe('https://api.groq.com/openai/v1/chat/completions');
		expect(calls[0].authorization).toBe('Bearer gsk_one');
		expect(calls[0].headers.get('content-type')).toBe('application/json');
		expect(JSON.parse(calls[0].body)).toStrictEqual({
			model: PRIMARY,
			messages: [{ role: 'system', content: REQUEST.system }, ...REQUEST.messages],
			temperature: 0.2,
			max_tokens: 500,
			stream: false
		});
		expect(result).toStrictEqual({
			text: 'Tap Settings.',
			provider: 'groq',
			model: PRIMARY,
			keyIndex: 0,
			inputTokens: 21,
			outputTokens: 8
		});
	});

	it('given a custom endpoint without keys, when generating, then it posts to that endpoint without authorization, with the extra headers, model, temperature and request max tokens', async () => {
		const { fetch, calls } = fakeFetch([
			{ status: 200, body: { choices: [{ message: { content: 'ok' } }] } }
		]);
		const provider = openAICompatible({
			name: 'zorin-vllm',
			baseUrl: 'https://llm.example.test/v1/',
			models: ['qwen-local'],
			temperature: 0.5,
			maxTokens: 300,
			headers: { 'cf-access-client-id': 'id-1' },
			fetch
		});

		const result = await provider.generate({
			messages: [{ role: 'user', content: 'hi' }],
			maxTokens: 120
		});

		expect(calls[0].url).toBe('https://llm.example.test/v1/chat/completions');
		expect(calls[0].authorization).toBeNull();
		expect(calls[0].headers.get('cf-access-client-id')).toBe('id-1');
		expect(JSON.parse(calls[0].body)).toStrictEqual({
			model: 'qwen-local',
			messages: [{ role: 'user', content: 'hi' }],
			temperature: 0.5,
			max_tokens: 120,
			stream: false
		});
		expect(result).toStrictEqual({ text: 'ok', provider: 'zorin-vllm', model: 'qwen-local' });
	});

	it('given bad options, when created, then it throws', () => {
		expect(() => openAICompatible({ models: [] })).toThrow(TypeError);
		expect(() => openAICompatible({ models: [''] })).toThrow(TypeError);
		expect(() => openAICompatible({ keys: [''] })).toThrow(TypeError);
		expect(() => openAICompatible({ timeoutMs: 0 })).toThrow(TypeError);
		expect(() => openAICompatible({ maxAttempts: 0 })).toThrow(TypeError);
		expect(() => openAICompatible({ baseUrl: '' })).toThrow(TypeError);
	});
});

describe('openAICompatible key rotation and fallbacks', () => {
	it('given a 429 with retry-after on the first key, when generating, then the same body is retried on the next key and the first key is skipped until its cooldown ends', async () => {
		let now = T0;
		const { fetch, calls } = fakeFetch((call) =>
			call.authorization === 'Bearer gsk_a'
				? { status: 429, body: { error: { type: 'rate_limit' } }, headers: { 'retry-after': '30' } }
				: { status: 200, body: completion('from b') }
		);
		const provider = openAICompatible({ keys: ['gsk_a', 'gsk_b'], fetch, now: () => now });

		const first = await provider.generate(REQUEST);
		const second = await provider.generate(REQUEST);
		now += 30000;
		await provider.generate(REQUEST);

		expect(first).toMatchObject({ text: 'from b', keyIndex: 1, model: PRIMARY });
		expect(second).toMatchObject({ keyIndex: 1 });
		expect(calls.map((c) => c.authorization)).toEqual([
			'Bearer gsk_a',
			'Bearer gsk_b',
			'Bearer gsk_b',
			'Bearer gsk_a',
			'Bearer gsk_b'
		]);
		expect(calls[1].body).toBe(calls[0].body);
	});

	it('given the only key is rate limited on the primary model, when generating, then the fallback model is tried with that key', async () => {
		const { fetch, calls } = fakeFetch((call) =>
			call.model === PRIMARY
				? { status: 429, headers: { 'retry-after': '12' } }
				: { status: 200, body: completion('small model answer') }
		);
		const log = events();
		const provider = openAICompatible({
			keys: ['gsk_a'],
			models: [PRIMARY, FALLBACK],
			fetch,
			now: () => T0,
			onEvent: log.onEvent
		});

		const result = await provider.generate(REQUEST);

		expect(result).toMatchObject({ text: 'small model answer', model: FALLBACK, keyIndex: 0 });
		expect(calls.map((c) => c.model)).toEqual([PRIMARY, FALLBACK]);
		expect(JSON.parse(calls[1].body)).toMatchObject({ model: FALLBACK, temperature: 0.2 });
		expect(log.list.map((e) => [e.kind, e.model, e.outcome])).toEqual([
			['attempt', PRIMARY, 'rate_limited'],
			['attempt', FALLBACK, 'ok']
		]);
		expect(log.list[0]).toMatchObject({ keyIndex: 0, status: 429, cooldownMs: 12000 });
	});

	it('given every key cooling for every model, when generating, then it fails RATE_LIMITED with the earliest wait and sends nothing', async () => {
		const { fetch, calls } = fakeFetch([
			{ status: 429, headers: { 'retry-after': '20' } },
			{ status: 429, headers: { 'retry-after': '8' } }
		]);
		const log = events();
		const provider = openAICompatible({
			keys: ['gsk_a'],
			models: [PRIMARY, FALLBACK],
			fetch,
			now: () => T0,
			onEvent: log.onEvent
		});

		const first = await rejection(provider.generate(REQUEST));
		const sentBefore = calls.length;
		const second = await rejection(provider.generate(REQUEST));

		expect(first).toMatchObject({ code: 'RATE_LIMITED', provider: 'groq', retryAfterMs: 8000 });
		expect(second).toMatchObject({ code: 'RATE_LIMITED', retryAfterMs: 8000 });
		expect(calls).toHaveLength(sentBefore);
		expect(log.list.filter((e) => e.kind === 'exhausted').map((e) => e.model)).toContain(FALLBACK);
	});

	it('given a rejected key, when generating, then the next key is used and the rejected key rests', async () => {
		const { fetch, calls } = fakeFetch((call) =>
			call.authorization === 'Bearer gsk_bad'
				? { status: 401, body: { error: { type: 'invalid_api_key' } } }
				: { status: 200, body: completion('fine') }
		);
		const provider = openAICompatible({ keys: ['gsk_bad', 'gsk_good'], fetch, now: () => T0 });

		await provider.generate(REQUEST);
		await provider.generate(REQUEST);

		expect(calls.map((c) => c.authorization)).toEqual([
			'Bearer gsk_bad',
			'Bearer gsk_good',
			'Bearer gsk_good'
		]);
	});

	it('given a server error or an unreachable endpoint on the primary model, when generating, then the fallback model answers; when every model fails, then it fails UNAVAILABLE', async () => {
		const flaky = fakeFetch([{ status: 503 }, { status: 200, body: completion('backup') }]);
		const provider = openAICompatible({
			keys: ['gsk_a'],
			models: [PRIMARY, FALLBACK],
			fetch: flaky.fetch,
			now: () => T0
		});
		expect(await provider.generate(REQUEST)).toMatchObject({ text: 'backup', model: FALLBACK });

		const down = fakeFetch(['network', { status: 500 }]);
		const failing = openAICompatible({
			keys: ['gsk_a'],
			models: [PRIMARY, FALLBACK],
			fetch: down.fetch,
			now: () => T0
		});
		const error = await rejection(failing.generate(REQUEST));
		expect(error).toMatchObject({ code: 'UNAVAILABLE', provider: 'groq', status: 500 });
		expect(down.calls).toHaveLength(2);
	});

	it('given a response without text or with a malformed body, when generating, then it is treated as unavailable', async () => {
		for (const body of [
			{ choices: [] },
			{ choices: [{ message: { content: '' } }] },
			'not json at all',
			null
		]) {
			const { fetch } = fakeFetch([{ status: 200, body }]);
			const provider = openAICompatible({ keys: ['gsk_a'], fetch, now: () => T0 });
			expect(await rejection(provider.generate(REQUEST)), JSON.stringify(body)).toMatchObject({
				code: 'UNAVAILABLE'
			});
		}
	});

	it('given a 400 bad request, when generating, then it fails BAD_REQUEST without trying other keys or models', async () => {
		const { fetch, calls } = fakeFetch([{ status: 400, body: { error: { type: 'bad' } } }]);
		const provider = openAICompatible({
			keys: ['gsk_a', 'gsk_b'],
			models: [PRIMARY, FALLBACK],
			fetch,
			now: () => T0
		});
		expect(await rejection(provider.generate(REQUEST))).toMatchObject({
			code: 'BAD_REQUEST',
			status: 400
		});
		expect(calls).toHaveLength(1);
	});

	it('given a model that hangs past the timeout, when generating, then the attempt is aborted and the fallback model answers; when all hang, then it fails TIMEOUT', async () => {
		const slow = fakeFetch((call) =>
			call.model === PRIMARY ? 'hang' : { status: 200, body: completion('quick') }
		);
		const provider = openAICompatible({
			keys: ['gsk_a'],
			models: [PRIMARY, FALLBACK],
			timeoutMs: 20,
			fetch: slow.fetch
		});
		expect(await provider.generate(REQUEST)).toMatchObject({ text: 'quick', model: FALLBACK });

		const stuck = fakeFetch(() => 'hang');
		const log = events();
		const hanging = openAICompatible({
			keys: ['gsk_a'],
			models: [PRIMARY, FALLBACK],
			timeoutMs: 20,
			fetch: stuck.fetch,
			onEvent: log.onEvent
		});
		expect(await rejection(hanging.generate(REQUEST))).toMatchObject({ code: 'TIMEOUT' });
		expect(log.list.map((e) => e.outcome)).toEqual(['timeout', 'timeout']);
	});

	it('given the caller aborts, when generating, then it fails ABORTED and makes no further attempts', async () => {
		const { fetch, calls } = fakeFetch(() => 'hang');
		const provider = openAICompatible({
			keys: ['gsk_a', 'gsk_b'],
			models: [PRIMARY, FALLBACK],
			timeoutMs: 5000,
			fetch
		});
		const controller = new AbortController();
		const pending = provider.generate({ ...REQUEST, signal: controller.signal });
		await vi.waitFor(() => expect(calls).toHaveLength(1));
		controller.abort();

		expect(await rejection(pending)).toMatchObject({ code: 'ABORTED' });
		expect(calls).toHaveLength(1);

		const before = new AbortController();
		before.abort();
		expect(await rejection(provider.generate({ ...REQUEST, signal: before.signal }))).toMatchObject(
			{ code: 'ABORTED' }
		);
		expect(calls).toHaveLength(1);
	});

	it('given maxAttempts, when every attempt is rate limited, then no more than that many requests are sent', async () => {
		const { fetch, calls } = fakeFetch(() => ({ status: 429, headers: { 'retry-after': '5' } }));
		const provider = openAICompatible({
			keys: ['gsk_a', 'gsk_b', 'gsk_c'],
			models: [PRIMARY, FALLBACK],
			maxAttempts: 4,
			fetch,
			now: () => T0
		});
		expect(await rejection(provider.generate(REQUEST))).toMatchObject({ code: 'RATE_LIMITED' });
		expect(calls).toHaveLength(4);
	});

	it('given concurrent requests and two keys with one request left each, when generating together, then each request uses a different key', async () => {
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const store = createMemoryKeyStateStore(() => T0);
		const primer = fakeFetch([
			{
				status: 200,
				body: completion('a'),
				headers: { 'x-ratelimit-remaining-requests': '1', 'x-ratelimit-reset-requests': '9s' }
			},
			{
				status: 200,
				body: completion('b'),
				headers: { 'x-ratelimit-remaining-requests': '1', 'x-ratelimit-reset-requests': '9s' }
			}
		]);
		const primed = openAICompatible({
			keys: ['gsk_a', 'gsk_b'],
			fetch: primer.fetch,
			now: () => T0,
			keyring: { store }
		});
		await primed.generate(REQUEST);
		await primed.generate(REQUEST);

		const auths: Array<string | null> = [];
		const slow = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
			auths.push(new Headers(init?.headers).get('authorization'));
			await gate;
			return new Response(JSON.stringify(completion('x')), { status: 200 });
		});
		const provider = openAICompatible({
			keys: ['gsk_a', 'gsk_b'],
			fetch: slow as unknown as typeof fetch,
			now: () => T0,
			keyring: { store }
		});
		const both = Promise.all([provider.generate(REQUEST), provider.generate(REQUEST)]);
		await vi.waitFor(() => expect(auths).toHaveLength(2));
		release();
		await both;

		expect([...auths].sort()).toEqual(['Bearer gsk_a', 'Bearer gsk_b']);
	});
	it('given a key with one request left, when an attempt times out, is aborted by the caller, throws a network error or returns a malformed body, then the lease is freed and the next request still gets the key', async () => {
		const scenarios: Array<{
			name: string;
			reply: Reply;
			timeoutMs: number;
			abort: boolean;
			code: string;
		}> = [
			{ name: 'timeout', reply: 'hang', timeoutMs: 20, abort: false, code: 'TIMEOUT' },
			{ name: 'abort', reply: 'hang', timeoutMs: 5000, abort: true, code: 'ABORTED' },
			{ name: 'network', reply: 'network', timeoutMs: 5000, abort: false, code: 'UNAVAILABLE' },
			{
				name: 'malformed',
				reply: { status: 200, body: 'not json at all' },
				timeoutMs: 5000,
				abort: false,
				code: 'UNAVAILABLE'
			}
		];
		for (const scenario of scenarios) {
			const { fetch, calls } = fakeFetch([
				{ status: 200, body: completion('prime'), headers: ONE_LEFT },
				scenario.reply,
				{ status: 200, body: completion('after'), headers: ONE_LEFT }
			]);
			const provider = openAICompatible({
				keys: ['gsk_a'],
				models: [PRIMARY],
				timeoutMs: scenario.timeoutMs,
				fetch,
				now: () => T0
			});
			await provider.generate(REQUEST);

			const controller = new AbortController();
			const failing = provider.generate({ ...REQUEST, signal: controller.signal });
			if (scenario.abort) {
				await vi.waitFor(() => expect(calls).toHaveLength(2));
				controller.abort();
			}
			expect(await rejection(failing), scenario.name).toMatchObject({ code: scenario.code });

			const after = await provider.generate(REQUEST);
			expect(after, scenario.name).toMatchObject({ text: 'after', keyIndex: 0 });
			expect(calls, scenario.name).toHaveLength(3);
		}
	});

	it('given the caller aborts while an attempt waits on the keyring, when the keyring answers late, then it fails ABORTED, sends nothing and leaves the key free', async () => {
		const inner = createMemoryKeyStateStore(() => T0);
		let hold: Promise<void> | null = null;
		let waiting = 0;
		const store: KeyStateStore = {
			async get(key) {
				if (hold) {
					waiting += 1;
					await hold;
				}
				return inner.get(key);
			},
			set: (key, state, ttl) => inner.set(key, state, ttl)
		};
		const { fetch, calls } = fakeFetch([
			{ status: 200, body: completion('prime'), headers: ONE_LEFT },
			{ status: 200, body: completion('after'), headers: ONE_LEFT }
		]);
		const provider = openAICompatible({
			keys: ['gsk_a'],
			models: [PRIMARY],
			fetch,
			now: () => T0,
			keyring: { store }
		});
		await provider.generate(REQUEST);

		let release: () => void = () => undefined;
		hold = new Promise<void>((resolve) => {
			release = resolve;
		});
		const controller = new AbortController();
		const pending = provider.generate({ ...REQUEST, signal: controller.signal });
		const outcome = settle(pending);
		await vi.waitFor(() => expect(waiting).toBeGreaterThan(0));
		controller.abort();
		release();

		const settled = await within(outcome);
		expect(settled.ok).toBe(false);
		expect(!settled.ok && settled.error).toBeInstanceOf(ProviderError);
		expect(!settled.ok && settled.error).toMatchObject({ code: 'ABORTED' });
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(calls).toHaveLength(1);

		const after = await provider.generate(REQUEST);
		expect(after).toMatchObject({ text: 'after', keyIndex: 0 });
		expect(calls).toHaveLength(2);
	});

	it('given onEvent re-enters generate synchronously, when two keys have one request left, then the nested requests lease different keys, finish, and nothing stays reserved', async () => {
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let hold = false;
		let armed = false;
		const auths: Array<string | null> = [];
		const nested: Array<Promise<Settled>> = [];
		const slow = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
			if (hold) {
				auths.push(new Headers(init?.headers).get('authorization'));
				await gate;
			}
			return new Response(JSON.stringify(completion('ok')), { status: 200, headers: ONE_LEFT });
		});
		const provider: ChatProvider = openAICompatible({
			keys: ['gsk_a', 'gsk_b'],
			models: [PRIMARY],
			fetch: slow as unknown as typeof fetch,
			now: () => T0,
			onEvent: () => {
				if (!armed) return;
				armed = false;
				hold = true;
				nested.push(settle(provider.generate(REQUEST)), settle(provider.generate(REQUEST)));
			}
		});
		await provider.generate(REQUEST);
		expect((await provider.generate(REQUEST)).keyIndex).toBe(1);

		armed = true;
		const outer = await within(provider.generate(REQUEST));
		expect(outer.text).toBe('ok');
		expect(nested).toHaveLength(2);
		await vi.waitFor(() => expect(auths).toHaveLength(2));
		expect([...auths].sort()).toEqual(['Bearer gsk_a', 'Bearer gsk_b']);
		release();

		const results = await within(Promise.all(nested));
		expect(results.map((r) => r.ok)).toEqual([true, true]);
		expect(await within(provider.generate(REQUEST))).toMatchObject({ text: 'ok' });
		expect(await within(provider.generate(REQUEST))).toMatchObject({ text: 'ok' });
	});
});

describe('openAICompatible events', () => {
	it('given headroom headers, when a request succeeds, then an attempt event reports the remaining requests and tokens, resets, status and duration', async () => {
		let now = T0;
		const { fetch } = fakeFetch(() => {
			now += 40;
			return {
				status: 200,
				body: completion('ok'),
				headers: {
					'x-ratelimit-remaining-requests': '99',
					'x-ratelimit-remaining-tokens': '5000',
					'x-ratelimit-reset-requests': '1m',
					'x-ratelimit-reset-tokens': '2s'
				}
			};
		});
		const log = events();
		const provider = openAICompatible({
			keys: ['gsk_a'],
			fetch,
			now: () => now,
			onEvent: log.onEvent
		});
		await provider.generate(REQUEST);

		expect(log.list).toStrictEqual([
			{
				kind: 'attempt',
				provider: 'groq',
				model: PRIMARY,
				keyIndex: 0,
				outcome: 'ok',
				status: 200,
				durationMs: 40,
				remainingRequests: 99,
				remainingTokens: 5000,
				resetRequestsMs: 60000,
				resetTokensMs: 2000,
				inputTokens: 21,
				outputTokens: 8
			}
		]);
	});

	it('given any outcome, when events are emitted, then they never contain the key or message text, and a throwing onEvent changes nothing', async () => {
		const { fetch } = fakeFetch([
			{ status: 429, headers: { 'retry-after': '3' } },
			{ status: 200, body: completion('The answer text') }
		]);
		const seen: string[] = [];
		const provider = openAICompatible({
			keys: ['gsk_secret_one', 'gsk_secret_two'],
			fetch,
			now: () => T0,
			onEvent: (event) => {
				seen.push(JSON.stringify(event));
				throw new Error('sink down');
			}
		});

		const result = await provider.generate(REQUEST);

		expect(result.text).toBe('The answer text');
		expect(seen).toHaveLength(2);
		for (const line of seen) {
			for (const secret of ['gsk_secret', 'password', 'settings', 'The answer text', 'support']) {
				expect(line).not.toContain(secret);
			}
		}
	});
});
