import type { RequestHandler } from '@sveltejs/kit';
import { get } from 'svelte/store';
import { describe, expect, it, vi } from 'vitest';
import { createSvelteKitChatHandler } from '$lib/sveltekit/handler.js';
import type { SvelteKitChatHandlerConfig } from '$lib/sveltekit/handler.js';
import type { GenerateInput } from '$lib/core/types.js';
import type { ProviderStreamEvent } from '$lib/providers/types.js';
import { createStreamChatStore } from '$lib/stream/store.js';
import type { StreamChatStore } from '$lib/stream/types.js';
import { ENDPOINT, NOW, assertConsistent, record, tick } from './harness.js';

type HandlerEvent = Parameters<RequestHandler>[0];

interface Built {
	store: StreamChatStore;
	inputs: GenerateInput[];
	aborted: boolean[];
	handler: RequestHandler;
}

function viaHandler(handler: RequestHandler): typeof fetch {
	return async (input, init) => {
		const request = new Request(new URL(String(input), 'http://localhost'), init);
		const event = {
			request,
			locals: {},
			getClientAddress: (): string => '192.0.2.9'
		} as unknown as HandlerEvent;
		return (await handler(event)) as Response;
	};
}

function build(
	script: (input: GenerateInput) => AsyncIterable<ProviderStreamEvent>,
	overrides: Partial<SvelteKitChatHandlerConfig> = {}
): Built {
	const inputs: GenerateInput[] = [];
	const aborted: boolean[] = [];
	const handler = createSvelteKitChatHandler({
		generate: async () => ({ text: 'unused' }),
		generateStream: (input) => {
			inputs.push(input);
			input.signal?.addEventListener('abort', () => aborted.push(true), { once: true });
			return script(input);
		},
		streamHoldBack: () => 0,
		session: { secret: 'test-secret-for-round-trips' },
		now: () => NOW,
		...overrides
	});
	const store = createStreamChatStore({
		apiEndpoint: ENDPOINT,
		fetch: viaHandler(handler),
		now: () => NOW
	});
	return { store, inputs, aborted, handler };
}

async function* answer(...texts: string[]): AsyncGenerator<ProviderStreamEvent> {
	for (const text of texts) yield { type: 'delta', text };
	yield { type: 'done', provider: 'fake', model: 'fake' };
}

describe('createStreamChatStore against the real handler and pipeline', () => {
	it('given a streamed answer with a tool, sources and a limiter, when it is sent, then the store shows the streamed pieces and ends with the reply, sources, tools and counter', async () => {
		const sources = [{ marker: 1, id: 'doc-1', title: 'Doc', url: '/doc' }];
		const { store } = build(
			async function* (input) {
				input.onToolEvent?.({ kind: 'tool', tool: 'lookup', ok: true });
				yield* answer('Hello ', 'there [1]');
			},
			{
				limiters: [{ name: 'daily', consume: () => ({ allowed: true, remaining: 4 }) }],
				resolveSources: () => sources
			}
		);
		const recorder = record(store);

		await store.sendMessage('Hi');

		const state = get(store);
		const reply = state.messages.at(-1);
		expect(reply?.role).toBe('assistant');
		expect(reply?.content).toContain('Hello there');
		expect(reply?.streaming).toBe(false);
		expect(reply?.sources).toStrictEqual(sources);
		expect(reply?.tools).toStrictEqual([{ name: 'lookup', ok: true }]);
		expect(state.remaining).toBe(4);
		expect(state.hasSession).toBe(true);
		expect(state.announcement).toBe(reply?.content);
		expect(recorder.snapshots.some((s) => s.messages.at(-1)?.streaming === true)).toBe(true);
		expect(recorder.snapshots.flatMap(assertConsistent)).toStrictEqual([]);
	});

	it('given a human check, when the first send is refused and a proof is submitted, then the same message succeeds and later turns continue the signed chain without another proof', async () => {
		const verifyHuman = vi.fn(({ proof }: { proof: unknown }) => proof === 'good');
		const { store, inputs } = build(() => answer('ok'), { verifyHuman });

		await store.sendMessage('q1');
		expect(get(store).gate).toMatchObject({ kind: 'human-check', code: 'HUMAN_CHECK_REQUIRED' });
		await store.submitHumanProof('bad');
		expect(get(store).gate).toMatchObject({
			kind: 'human-check',
			code: 'HUMAN_CHECK_FAILED',
			failed: true
		});
		await store.submitHumanProof('good');
		expect(get(store).gate).toBeNull();
		await store.sendMessage('q2');
		await store.sendMessage('q3');

		expect(get(store).error).toBeNull();
		expect(verifyHuman).toHaveBeenCalledTimes(2);
		expect(get(store).messages.map((m) => m.role)).toStrictEqual([
			'user',
			'assistant',
			'user',
			'assistant',
			'user',
			'assistant'
		]);
		expect(inputs.map((input) => input.history.length)).toStrictEqual([0, 2, 4]);
	});

	it('given a limiter that refuses, when a message is sent, then the rate-limit gate carries the retry delay, the absolute retry time and the counter', async () => {
		const { store } = build(() => answer('never'), {
			limiters: [
				{ name: 'ip', consume: () => ({ allowed: false, remaining: 0, resetAt: NOW + 60_000 }) }
			]
		});

		await store.sendMessage('q');

		const state = get(store);
		expect(state.gate).toMatchObject({ kind: 'rate-limit', code: 'RATE_LIMITED' });
		expect(state.error?.status).toBe(429);
		expect(state.error?.retryAfterMs).toBe(60_000);
		expect(state.error?.retryAt).toBe(NOW + 60_000);
		expect(state.gate).toMatchObject({ retryAfterMs: 60_000, retryAt: NOW + 60_000 });
		expect(state.remaining).toBe(0);
		expect(state.messages.map((m) => m.role)).toStrictEqual(['user']);
	});

	it('given a provider that fails after the first delta, when the pipeline reports the error, then the partial text is removed and the redacted error shows with its gate', async () => {
		const { store } = build(async function* () {
			yield { type: 'delta', text: 'Half an answer' };
			throw new Error('secret upstream detail');
		});
		const recorder = record(store);

		await store.sendMessage('q');

		const state = get(store);
		expect(state.messages.map((m) => m.role)).toStrictEqual(['user']);
		expect(state.error).toMatchObject({ code: 'CHAT_UNAVAILABLE', status: 503 });
		expect(state.gate).toMatchObject({ kind: 'unavailable' });
		expect(JSON.stringify(state)).not.toContain('secret upstream detail');
		expect(recorder.snapshots.flatMap(assertConsistent)).toStrictEqual([]);
	});

	it('given an answer that is still streaming, when the store is cancelled, then the provider signal aborts and the store is idle', async () => {
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { store, aborted } = build(async function* () {
			yield { type: 'delta', text: 'streaming' };
			await gate;
			yield { type: 'done', provider: 'fake', model: 'fake' };
		});

		const sending = store.sendMessage('q');
		await tick(10);
		expect(get(store).messages.at(-1)?.content).toBe('streaming');
		store.cancel();
		await sending;
		await tick(5);
		release();

		expect(aborted).toStrictEqual([true]);
		expect(get(store)).toMatchObject({ phase: 'idle', error: null });
		expect(get(store).messages.map((m) => m.role)).toStrictEqual(['user']);
	});

	it('given a handler without generateStream, when a message is sent, then the one-delta fallback still completes through the same store', async () => {
		const handler = createSvelteKitChatHandler({
			generate: async (input) => ({ text: `echo ${input.userMessage}` }),
			now: () => NOW
		});
		const store = createStreamChatStore({
			apiEndpoint: ENDPOINT,
			fetch: viaHandler(handler)
		});

		await store.sendMessage('ping');

		expect(get(store).messages.map((m) => [m.role, m.content])).toStrictEqual([
			['user', 'ping'],
			['assistant', 'echo ping']
		]);
	});

	it('given a legacy JSON-only chat endpoint, when a message is sent, then the store reads its JSON body and reports its failures with the HTTP status', async () => {
		const ok = createStreamChatStore({
			apiEndpoint: ENDPOINT,
			fetch: async () =>
				new Response(JSON.stringify({ success: true, message: 'legacy reply', remaining: 3 }), {
					headers: { 'content-type': 'application/json' }
				})
		});
		const denied = createStreamChatStore({
			apiEndpoint: ENDPOINT,
			fetch: async () =>
				new Response(
					JSON.stringify({ success: false, error: 'Rate limit exceeded.', remaining: 0 }),
					{
						status: 429,
						headers: { 'content-type': 'application/json' }
					}
				)
		});

		await ok.sendMessage('hi');
		await denied.sendMessage('hi');

		expect(get(ok).messages.at(-1)?.content).toBe('legacy reply');
		expect(get(ok).remaining).toBe(3);
		expect(get(denied).error).toMatchObject({
			code: 'SEND_FAILED',
			message: 'Rate limit exceeded.',
			status: 429
		});
		expect(get(denied).remaining).toBe(0);
	});
});
