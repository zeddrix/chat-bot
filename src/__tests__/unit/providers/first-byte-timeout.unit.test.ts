import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProviderError } from '../../../lib/providers/errors.js';
import { openAICompatible } from '../../../lib/providers/openai-compatible.js';
import type {
	OpenAICompatibleOptions,
	ProviderEvent,
	ProviderRequest
} from '../../../lib/providers/types.js';

const PRIMARY = 'qwen3.8-27b-nvfp4';
const FALLBACK = 'llama-3.1-8b-instant';
const REQUEST: ProviderRequest = { messages: [{ role: 'user', content: 'Hello there' }] };
const ONE_LEFT = { 'x-ratelimit-remaining-requests': '1', 'x-ratelimit-reset-requests': '60s' };

type Reply =
	| { status: number; body?: unknown; headers?: Record<string, string> }
	| 'hang'
	| 'network'
	| { headersThenStall: true };

function completion(text: string) {
	return { choices: [{ message: { role: 'assistant', content: text } }] };
}

function stalledBody(signal: AbortSignal | null | undefined): Response {
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			signal?.addEventListener('abort', () => controller.error(signal.reason));
		}
	});
	return new Response(stream, { status: 200 });
}

function fakeFetch(script: (model: string, index: number) => Reply) {
	const calls: Array<{ model: string; signal: AbortSignal | null }> = [];
	const fn = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
		const model = (JSON.parse(String(init?.body ?? '{}')) as { model: string }).model;
		calls.push({ model, signal: init?.signal ?? null });
		const reply = script(model, calls.length - 1);
		if (reply === 'network') throw new TypeError('fetch failed');
		if (reply === 'hang') {
			return new Promise<Response>((_, reject) => {
				init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
			});
		}
		if ('headersThenStall' in reply) return stalledBody(init?.signal);
		return new Response(JSON.stringify(reply.body ?? null), {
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
	throw new Error('expected a rejection');
}

function provider(options: Partial<OpenAICompatibleOptions>) {
	return openAICompatible({
		name: 'zorin',
		baseUrl: 'https://llm.example.test/v1',
		models: [PRIMARY],
		...options
	});
}

describe('firstByteTimeoutMs option', () => {
	it('given bad values, when created, then it throws; given a positive number or nothing, it is accepted', () => {
		for (const bad of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, '40']) {
			expect(() => provider({ firstByteTimeoutMs: bad as unknown as number }), String(bad)).toThrow(
				TypeError
			);
		}
		expect(() => provider({ firstByteTimeoutMs: 40 })).not.toThrow();
		expect(() => provider({})).not.toThrow();
	});
});

function watch(promise: Promise<unknown>) {
	const state = { settled: false };
	promise.then(
		() => {
			state.settled = true;
		},
		() => {
			state.settled = true;
		}
	);
	return state;
}

describe('first-byte timeout', () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('given response headers that never arrive, when the first-byte timeout passes, then the attempt is aborted as TIMEOUT long before the total timeout and the event names the first-byte phase', async () => {
		const { fetch, calls } = fakeFetch(() => 'hang');
		const log = events();
		const local = provider({
			timeoutMs: 600,
			firstByteTimeoutMs: 25,
			fetch,
			onEvent: log.onEvent
		});

		const pending = rejection(local.generate(REQUEST));
		const state = watch(pending);
		await vi.advanceTimersByTimeAsync(24);
		expect(state.settled).toBe(false);
		await vi.advanceTimersByTimeAsync(1);

		expect(state.settled).toBe(true);
		expect(await pending).toMatchObject({ code: 'TIMEOUT', provider: 'zorin' });
		expect(calls[0].signal?.aborted).toBe(true);
		expect(log.list).toHaveLength(1);
		expect(log.list[0]).toMatchObject({ kind: 'attempt', outcome: 'timeout', phase: 'first_byte' });
	});

	it('given headers arrive in time but the body stalls, when the total timeout passes, then the first-byte timer no longer applies and the event names the total phase', async () => {
		const { fetch } = fakeFetch(() => ({ headersThenStall: true }));
		const log = events();
		const local = provider({
			timeoutMs: 120,
			firstByteTimeoutMs: 25,
			fetch,
			onEvent: log.onEvent
		});

		const pending = rejection(local.generate(REQUEST));
		const state = watch(pending);
		await vi.advanceTimersByTimeAsync(119);
		expect(state.settled).toBe(false);
		await vi.advanceTimersByTimeAsync(1);

		expect(await pending).toMatchObject({ code: 'TIMEOUT' });
		expect(log.list[0]).toMatchObject({ outcome: 'timeout', phase: 'total' });
	});

	it('given no first-byte timeout, when headers never arrive, then only the total timeout applies', async () => {
		const { fetch } = fakeFetch(() => 'hang');
		const log = events();
		const local = provider({ timeoutMs: 80, fetch, onEvent: log.onEvent });

		const pending = rejection(local.generate(REQUEST));
		const state = watch(pending);
		await vi.advanceTimersByTimeAsync(79);
		expect(state.settled).toBe(false);
		await vi.advanceTimersByTimeAsync(1);

		await pending;
		expect(log.list[0]).toMatchObject({ outcome: 'timeout', phase: 'total' });
	});

	it('given a first-byte timeout longer than the total timeout, when headers never arrive, then the total timeout wins and reports the total phase', async () => {
		const { fetch } = fakeFetch(() => 'hang');
		const log = events();
		const local = provider({ timeoutMs: 60, firstByteTimeoutMs: 500, fetch, onEvent: log.onEvent });

		const pending = rejection(local.generate(REQUEST));
		const state = watch(pending);
		await vi.advanceTimersByTimeAsync(59);
		expect(state.settled).toBe(false);
		await vi.advanceTimersByTimeAsync(1);

		expect(await pending).toMatchObject({ code: 'TIMEOUT' });
		expect(log.list[0]).toMatchObject({ outcome: 'timeout', phase: 'total' });
	});

	it('given headers that arrive before the first-byte timeout, when the response completes, then the answer is returned, no timeout phase is reported and the timer never fires later', async () => {
		const { fetch } = fakeFetch(() => ({ status: 200, body: completion('hello') }));
		const log = events();
		const local = provider({
			timeoutMs: 400,
			firstByteTimeoutMs: 200,
			fetch,
			onEvent: log.onEvent
		});

		expect(await local.generate(REQUEST)).toMatchObject({ text: 'hello', model: PRIMARY });
		await vi.advanceTimersByTimeAsync(1000);

		expect(log.list).toHaveLength(1);
		expect(log.list[0].outcome).toBe('ok');
		expect(log.list[0].phase).toBeUndefined();
	});

	it('given the primary model stalls past the first-byte timeout, when a fallback model exists, then the fallback answers', async () => {
		const { fetch, calls } = fakeFetch((model) =>
			model === PRIMARY ? 'hang' : { status: 200, body: completion('fallback') }
		);
		const local = provider({
			models: [PRIMARY, FALLBACK],
			timeoutMs: 600,
			firstByteTimeoutMs: 25,
			fetch
		});

		const pending = local.generate(REQUEST);
		const state = watch(pending);
		await vi.advanceTimersByTimeAsync(25);

		expect(state.settled).toBe(true);
		expect(await pending).toMatchObject({ text: 'fallback', model: FALLBACK });
		expect(calls.map((call) => call.model)).toEqual([PRIMARY, FALLBACK]);
	});

	it('given a key with one request left, when an attempt hits the first-byte timeout, then the lease is freed and the next request still gets the key', async () => {
		let stall = true;
		const { fetch, calls } = fakeFetch(() =>
			stall ? 'hang' : { status: 200, body: completion('ok'), headers: ONE_LEFT }
		);
		const local = provider({
			keys: [{ key: 'gsk_a', group: 'org' }],
			timeoutMs: 600,
			firstByteTimeoutMs: 25,
			fetch
		});

		const failed = rejection(local.generate(REQUEST));
		const state = watch(failed);
		await vi.advanceTimersByTimeAsync(25);
		expect(state.settled).toBe(true);
		expect(await failed).toMatchObject({ code: 'TIMEOUT' });
		stall = false;
		expect(await local.generate(REQUEST)).toMatchObject({ text: 'ok', keyIndex: 0 });
		expect(calls).toHaveLength(2);
	});

	it('given the caller aborts while waiting for headers, when the first-byte timer is pending, then it fails ABORTED, not TIMEOUT, and no timer fires later', async () => {
		const { fetch } = fakeFetch(() => 'hang');
		const log = events();
		const local = provider({ timeoutMs: 600, firstByteTimeoutMs: 60, fetch, onEvent: log.onEvent });
		const controller = new AbortController();

		const pending = rejection(local.generate({ ...REQUEST, signal: controller.signal }));
		await vi.advanceTimersByTimeAsync(0);
		expect(fetch).toHaveBeenCalledTimes(1);
		controller.abort();

		expect(await pending).toMatchObject({ code: 'ABORTED' });
		await vi.advanceTimersByTimeAsync(1000);
		expect(log.list).toHaveLength(1);
		expect(log.list[0]).toMatchObject({ outcome: 'aborted' });
		expect(log.list[0].phase).toBeUndefined();
	});

	it('given repeated requests against a stalled box, when each hits the first-byte timeout, then every request fails the same way with no state kept', async () => {
		const { fetch, calls } = fakeFetch(() => 'hang');
		const local = provider({ timeoutMs: 600, firstByteTimeoutMs: 20, fetch });

		for (let round = 0; round < 3; round += 1) {
			const failed = rejection(local.generate(REQUEST));
			const state = watch(failed);
			await vi.advanceTimersByTimeAsync(20);
			expect(state.settled).toBe(true);
			expect(await failed).toMatchObject({ code: 'TIMEOUT' });
		}
		expect(calls).toHaveLength(3);
	});
});
