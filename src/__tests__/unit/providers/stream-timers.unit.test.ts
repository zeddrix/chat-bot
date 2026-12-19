import { getEventListeners } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProviderError } from '../../../lib/providers/errors.js';
import { openAICompatible } from '../../../lib/providers/openai-compatible.js';
import type {
	OpenAICompatibleOptions,
	ProviderEvent,
	ProviderRequest,
	ProviderStreamEvent
} from '../../../lib/providers/types.js';
import {
	DONE,
	controlled,
	delta,
	event,
	fakeFetch,
	finishChunk,
	streamResponse,
	text,
	toolChunk,
	usageChunk
} from './stream-harness.js';

interface RingLog {
	record: number;
	release: number;
}

const spies = vi.hoisted(() => ({ rings: [] as Array<{ record: number; release: number }> }));

vi.mock('../../../lib/providers/keyring.js', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../../lib/providers/keyring.js')>();
	return {
		...actual,
		createKeyring: (...args: Parameters<typeof actual.createKeyring>) => {
			const ring = actual.createKeyring(...args);
			const log: RingLog = { record: 0, release: 0 };
			spies.rings.push(log);
			return {
				size: ring.size,
				acquire: ring.acquire,
				record: async (...rest: Parameters<typeof ring.record>) => {
					log.record += 1;
					return ring.record(...rest);
				},
				release: (lease: Parameters<typeof ring.release>[0]) => {
					log.release += 1;
					ring.release(lease);
				}
			};
		}
	};
});

vi.setConfig({ testTimeout: 60_000 });

const M1 = 'llama-3.3-70b-versatile';
const M2 = 'llama-3.1-8b-instant';
const REQUEST: ProviderRequest = { messages: [{ role: 'user', content: 'Hello there' }] };
const KEYS = [{ key: 'gsk_timer_key_secret', group: 'acct' }];

function make(options: Partial<OpenAICompatibleOptions> = {}) {
	return openAICompatible({
		name: 'zorin',
		baseUrl: 'https://llm.example.test/v1',
		models: [M1],
		keys: KEYS,
		...options
	});
}

function sink() {
	const list: ProviderEvent[] = [];
	return { list, onEvent: (item: ProviderEvent) => void list.push(item) };
}

function consume(iterable: AsyncIterable<ProviderStreamEvent>) {
	const out: { events: ProviderStreamEvent[]; error?: ProviderError; done: boolean } = {
		events: [],
		done: false
	};
	const promise = (async () => {
		try {
			for await (const item of iterable) out.events.push(item);
		} catch (error) {
			out.error = error as ProviderError;
		}
		out.done = true;
	})();
	return { out, promise };
}

async function tick(ms: number): Promise<void> {
	await vi.advanceTimersByTimeAsync(ms);
}

beforeEach(() => {
	spies.rings.length = 0;
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
});

describe('openAICompatible.stream first chunk timer', () => {
	it('given a body that sends nothing, when the first chunk timeout is N, then N minus one does not fire and N fires TIMEOUT with phase first_chunk', async () => {
		const events = sink();
		const body = streamResponse([], { end: 'stall' });
		const { fetch } = fakeFetch(() => body);
		const { out } = consume(
			make({ fetch, firstByteTimeoutMs: 1000, timeoutMs: 60_000, onEvent: events.onEvent }).stream!(
				REQUEST
			)
		);
		await tick(999);
		expect(out.done).toBe(false);
		await tick(1);
		expect(out.done).toBe(true);
		expect(out.error?.code).toBe('TIMEOUT');
		expect(events.list).toHaveLength(1);
		expect(events.list[0]).toMatchObject({
			outcome: 'timeout',
			phase: 'first_chunk',
			streamed: true
		});
		expect(spies.rings[0]).toEqual({ record: 1, release: 1 });
		expect(vi.getTimerCount()).toBe(0);
	});

	it('given headers that never arrive, when the first chunk timeout fires, then the attempt times out in the same phase', async () => {
		const events = sink();
		const { fetch, calls } = fakeFetch(() => 'hang');
		const { out } = consume(
			make({ fetch, firstByteTimeoutMs: 1000, timeoutMs: 60_000, onEvent: events.onEvent }).stream!(
				REQUEST
			)
		);
		await tick(999);
		expect(out.done).toBe(false);
		await tick(1);
		expect(out.error?.code).toBe('TIMEOUT');
		expect(events.list[0]).toMatchObject({ phase: 'first_chunk' });
		expect(calls[0].signal?.aborted).toBe(true);
		expect(spies.rings[0]).toEqual({ record: 0, release: 1 });
		expect(vi.getTimerCount()).toBe(0);
	});

	it('given a fetch that ignores the abort signal, when the first chunk timeout fires, then the attempt still ends and the late response is cancelled', async () => {
		const late = streamResponse([delta('late')], { end: 'stall' });
		let release: (response: Response) => void = () => undefined;
		const { fetch } = fakeFetch(
			() =>
				new Promise<Response>((resolve) => {
					release = resolve;
				})
		);
		const { out } = consume(
			make({ fetch, firstByteTimeoutMs: 500, timeoutMs: 60_000 }).stream!(REQUEST)
		);
		await tick(500);
		expect(out.error?.code).toBe('TIMEOUT');
		release(late);
		await tick(0);
		await expect(late.body?.getReader().read()).resolves.toBeDefined();
	});

	it('given only keepalive comments and role chunks, when time passes, then the first chunk timer still fires', async () => {
		const live = controlled();
		const { fetch } = fakeFetch(() => live.response);
		const { out } = consume(
			make({ fetch, firstByteTimeoutMs: 1000, timeoutMs: 60_000 }).stream!(REQUEST)
		);
		live.push(': keepalive\n\n');
		await tick(400);
		live.push(event({ choices: [{ index: 0, delta: { role: 'assistant', content: '' } }] }));
		await tick(599);
		expect(out.done).toBe(false);
		await tick(1);
		expect(out.error?.code).toBe('TIMEOUT');
		expect(live.state.cancelled).toBe(true);
	});

	it('given a content, usage or tool event, when it arrives just before the timeout, then the first chunk timer is cleared for good', async () => {
		const openers = [
			delta('hi'),
			usageChunk(1, 1),
			toolChunk(0, { id: 'a', name: 'lookup', arguments: '{}' })
		];
		for (const opener of openers) {
			const live = controlled();
			const { fetch } = fakeFetch(() => live.response);
			const { out } = consume(
				make({ fetch, firstByteTimeoutMs: 1000, timeoutMs: 600_000 }).stream!({
					...REQUEST,
					tools: [{ name: 'lookup', description: 'd', parameters: { type: 'object' } }]
				})
			);
			await tick(999);
			live.push(opener);
			await tick(100_000);
			expect(out.done).toBe(false);
			live.push(delta('tail'));
			live.push(finishChunk());
			live.push(DONE);
			live.end();
			await tick(0);
			expect(out.error).toBeUndefined();
			expect(out.done).toBe(true);
			expect(vi.getTimerCount()).toBe(0);
		}
	});

	it('given the first model never sends a chunk, when its first chunk timer fires, then the next model answers', async () => {
		const stalled = streamResponse([], { end: 'stall' });
		const { fetch, calls } = fakeFetch((call) =>
			call.model === M1 ? stalled : streamResponse([delta('ok'), finishChunk(), DONE])
		);
		const { out } = consume(
			make({ fetch, models: [M1, M2], firstByteTimeoutMs: 1000, timeoutMs: 60_000 }).stream!(
				REQUEST
			)
		);
		await tick(1000);
		await tick(0);
		expect(out.error).toBeUndefined();
		expect(calls.map((call) => call.model)).toEqual([M1, M2]);
		expect(text(out.events)).toBe('ok');
		expect(spies.rings[0]).toEqual({ record: 2, release: 2 });
	});

	it('given a first chunk timeout longer than the total timeout, when nothing arrives, then the total timer wins with phase total', async () => {
		const events = sink();
		const { fetch } = fakeFetch(() => streamResponse([], { end: 'stall' }));
		const { out } = consume(
			make({ fetch, firstByteTimeoutMs: 5000, timeoutMs: 2000, onEvent: events.onEvent }).stream!(
				REQUEST
			)
		);
		await tick(1999);
		expect(out.done).toBe(false);
		await tick(1);
		expect(out.error?.code).toBe('TIMEOUT');
		expect(events.list[0]).toMatchObject({ phase: 'total' });
	});
});

describe('openAICompatible.stream idle timer', () => {
	it('given a quiet body after the first delta, when the idle timeout is N, then data at N minus one resets it and N without data throws TIMEOUT with phase idle', async () => {
		const events = sink();
		const live = controlled();
		const { fetch, calls } = fakeFetch(() => live.response);
		const { out } = consume(
			make({
				fetch,
				models: [M1, M2],
				idleTimeoutMs: 500,
				timeoutMs: 600_000,
				onEvent: events.onEvent
			}).stream!(REQUEST)
		);
		live.push(delta('a'));
		await tick(499);
		expect(out.done).toBe(false);
		live.push(delta('b'));
		await tick(499);
		expect(out.done).toBe(false);
		await tick(1);
		expect(out.done).toBe(true);
		expect(out.error?.code).toBe('TIMEOUT');
		expect(text(out.events)).toBe('ab');
		expect(calls).toHaveLength(1);
		expect(events.list).toHaveLength(1);
		expect(events.list[0]).toMatchObject({ outcome: 'timeout', phase: 'idle' });
		expect(spies.rings[0]).toEqual({ record: 1, release: 1 });
		expect(live.state.cancelled).toBe(true);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('given keepalive comments, when they arrive inside the idle window, then they keep the connection alive', async () => {
		const live = controlled();
		const { fetch } = fakeFetch(() => live.response);
		const { out } = consume(
			make({ fetch, idleTimeoutMs: 500, timeoutMs: 600_000 }).stream!(REQUEST)
		);
		live.push(delta('a'));
		for (let round = 0; round < 10; round += 1) {
			await tick(400);
			live.push(': keepalive\n\n');
		}
		expect(out.done).toBe(false);
		live.push(finishChunk());
		live.push(DONE);
		live.end();
		await tick(0);
		expect(out.error).toBeUndefined();
		expect(text(out.events)).toBe('a');
	});

	it('given a consumer that pauses between events, when it is slow, then the idle timer is not running and the stream resumes intact', async () => {
		const live = controlled();
		const { fetch } = fakeFetch(() => live.response);
		const iterator = make({ fetch, idleTimeoutMs: 500, timeoutMs: 600_000 }).stream!(REQUEST)[
			Symbol.asyncIterator
		]();
		live.push(delta('a'));
		live.push(delta('b'));
		const first = await iterator.next();
		expect(first.value).toEqual({ type: 'delta', text: 'a' });
		await tick(10_000);
		const second = await iterator.next();
		expect(second.value).toEqual({ type: 'delta', text: 'b' });
		live.push(finishChunk());
		live.push(DONE);
		live.end();
		expect((await iterator.next()).value).toMatchObject({ type: 'done' });
	});

	it('given a body that goes quiet before any event, when the idle timer fires, then the next model answers', async () => {
		const stalled = streamResponse([': hello\n\n'], { end: 'stall' });
		const { fetch, calls } = fakeFetch((call) =>
			call.model === M1 ? stalled : streamResponse([delta('ok'), finishChunk(), DONE])
		);
		const { out } = consume(
			make({ fetch, models: [M1, M2], idleTimeoutMs: 500, timeoutMs: 600_000 }).stream!(REQUEST)
		);
		await tick(500);
		await tick(0);
		expect(out.error).toBeUndefined();
		expect(calls).toHaveLength(2);
		expect(text(out.events)).toBe('ok');
	});

	it('given no idle option, when the body goes quiet, then only the total timer applies', async () => {
		const live = controlled();
		const { fetch } = fakeFetch(() => live.response);
		const { out } = consume(make({ fetch, timeoutMs: 5000 }).stream!(REQUEST));
		live.push(delta('a'));
		await tick(4999);
		expect(out.done).toBe(false);
		await tick(1);
		expect(out.error?.code).toBe('TIMEOUT');
	});
});

describe('openAICompatible.stream total timer', () => {
	it('given a stream that never ends, when the total timeout is N, then N minus one is alive and N throws TIMEOUT with phase total', async () => {
		const events = sink();
		const live = controlled();
		const { fetch, calls } = fakeFetch(() => live.response);
		const { out } = consume(
			make({
				fetch,
				models: [M1, M2],
				timeoutMs: 2000,
				idleTimeoutMs: 1000,
				onEvent: events.onEvent
			}).stream!(REQUEST)
		);
		for (let at = 0; at < 1900; at += 100) {
			live.push(delta('x'));
			await tick(100);
		}
		await tick(99);
		expect(out.done).toBe(false);
		await tick(1);
		expect(out.done).toBe(true);
		expect(out.error?.code).toBe('TIMEOUT');
		expect(out.events.length).toBe(19);
		expect(calls).toHaveLength(1);
		expect(events.list[0]).toMatchObject({ outcome: 'timeout', phase: 'total' });
		expect(vi.getTimerCount()).toBe(0);
	});

	it('given a consumer that stopped pulling, when the total timer fires, then the lease and body are released at once and the next pull throws TIMEOUT', async () => {
		const live = controlled();
		const { fetch } = fakeFetch(() => live.response);
		const iterator = make({ fetch, timeoutMs: 2000 }).stream!(REQUEST)[Symbol.asyncIterator]();
		live.push(delta('a'));
		await iterator.next();
		expect(spies.rings[0].release).toBe(0);
		await tick(2000);
		expect(spies.rings[0]).toEqual({ record: 1, release: 1 });
		expect(live.state.cancelled).toBe(true);
		expect(vi.getTimerCount()).toBe(0);
		await expect(iterator.next()).rejects.toMatchObject({ code: 'TIMEOUT' });
		expect(spies.rings[0].release).toBe(1);
	});

	it('given a stream that finishes in time, when it ends, then no timer is left running', async () => {
		const { fetch } = fakeFetch(() => streamResponse([delta('a'), finishChunk(), DONE]));
		const { out } = consume(
			make({ fetch, timeoutMs: 5000, firstByteTimeoutMs: 1000, idleTimeoutMs: 500 }).stream!(
				REQUEST
			)
		);
		await tick(0);
		expect(out.error).toBeUndefined();
		expect(vi.getTimerCount()).toBe(0);
	});

	it('given repeated timeouts and successes on one provider, when they end, then no timers or listeners accumulate', async () => {
		const controller = new AbortController();
		const { fetch } = fakeFetch((_, index) =>
			index % 2 === 0
				? streamResponse([delta('a'), finishChunk(), DONE])
				: streamResponse([], { end: 'stall' })
		);
		const provider = make({ fetch, firstByteTimeoutMs: 100, timeoutMs: 1000 });
		for (let round = 0; round < 10; round += 1) {
			const { out } = consume(provider.stream!({ ...REQUEST, signal: controller.signal }));
			await tick(1000);
			expect(out.done).toBe(true);
		}
		expect(vi.getTimerCount()).toBe(0);
		expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
		expect(spies.rings[0].release).toBe(10);
	});
});

describe('openAICompatible.stream abort at every phase', () => {
	function expectClean(signal: AbortSignal, log: RingLog, record: number): void {
		expect(log).toEqual({ record, release: 1 });
		expect(vi.getTimerCount()).toBe(0);
		expect(getEventListeners(signal, 'abort')).toHaveLength(0);
	}

	it('given an abort while a key is being acquired, when it fires, then the stream throws ABORTED and never calls fetch', async () => {
		const controller = new AbortController();
		const { fetch, calls } = fakeFetch(() => streamResponse([delta('a'), DONE]));
		const store = { get: () => new Promise<undefined>(() => undefined), set: () => undefined };
		const { out } = consume(
			make({ fetch, keyring: { store } }).stream!({ ...REQUEST, signal: controller.signal })
		);
		await tick(0);
		controller.abort();
		await tick(0);
		expect(out.error?.code).toBe('ABORTED');
		expect(calls).toHaveLength(0);
		expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
	});

	it('given an abort while fetch is pending and ignores the signal, when it fires, then ABORTED is thrown and the lease is released once', async () => {
		const controller = new AbortController();
		const late = streamResponse([delta('late')], { end: 'stall' });
		let finish: (response: Response) => void = () => undefined;
		const { fetch } = fakeFetch(
			() =>
				new Promise<Response>((resolve) => {
					finish = resolve;
				})
		);
		const events = sink();
		const { out } = consume(
			make({ fetch, onEvent: events.onEvent }).stream!({ ...REQUEST, signal: controller.signal })
		);
		await tick(0);
		controller.abort();
		await tick(0);
		expect(out.error?.code).toBe('ABORTED');
		expectClean(controller.signal, spies.rings[0], 0);
		expect(events.list.map((item) => item.outcome)).toEqual(['aborted']);
		finish(late);
		await tick(0);
	});

	it('given an abort while the keyring is recording, when it fires, then ABORTED is thrown and the lease is released once', async () => {
		const controller = new AbortController();
		const live = controlled();
		const { fetch } = fakeFetch(() => live.response);
		const store = { get: () => undefined, set: () => new Promise<void>(() => undefined) };
		const { out } = consume(
			make({ fetch, keyring: { store } }).stream!({ ...REQUEST, signal: controller.signal })
		);
		await tick(0);
		controller.abort();
		await tick(0);
		expect(out.error?.code).toBe('ABORTED');
		expectClean(controller.signal, spies.rings[0], 1);
		expect(live.state.cancelled).toBe(true);
	});

	it('given an abort after headers and before the first event, when it fires, then ABORTED is thrown, the body is cancelled and nothing leaks', async () => {
		const controller = new AbortController();
		const live = controlled();
		const { fetch, calls } = fakeFetch(() => live.response);
		const { out } = consume(
			make({ fetch, firstByteTimeoutMs: 5000, idleTimeoutMs: 5000 }).stream!({
				...REQUEST,
				signal: controller.signal
			})
		);
		await tick(10);
		controller.abort();
		await tick(0);
		expect(out.error?.code).toBe('ABORTED');
		expect(out.events).toEqual([]);
		expectClean(controller.signal, spies.rings[0], 1);
		expect(live.state.cancelled).toBe(true);
		expect(calls[0].signal?.aborted).toBe(true);
	});

	it('given an abort while the consumer awaits a mid stream read, when it fires, then ABORTED is thrown without trying another model', async () => {
		const controller = new AbortController();
		const live = controlled();
		const { fetch, calls } = fakeFetch(() => live.response);
		const { out } = consume(
			make({ fetch, models: [M1, M2], idleTimeoutMs: 5000 }).stream!({
				...REQUEST,
				signal: controller.signal
			})
		);
		live.push(delta('a'));
		await tick(10);
		controller.abort();
		await tick(0);
		expect(text(out.events)).toBe('a');
		expect(out.error?.code).toBe('ABORTED');
		expect(calls).toHaveLength(1);
		expectClean(controller.signal, spies.rings[0], 1);
	});

	it('given an abort while the consumer is suspended between events, when it next pulls, then it throws ABORTED and the lease was already released', async () => {
		const controller = new AbortController();
		const live = controlled();
		const { fetch } = fakeFetch(() => live.response);
		const iterator = make({ fetch }).stream!({ ...REQUEST, signal: controller.signal })[
			Symbol.asyncIterator
		]();
		live.push(delta('a') + delta('b'));
		await iterator.next();
		controller.abort();
		expectClean(controller.signal, spies.rings[0], 1);
		await expect(iterator.next()).rejects.toMatchObject({ code: 'ABORTED' });
		expect(spies.rings[0].release).toBe(1);
	});

	it('given an abort after the stream completed, when it fires, then nothing changes', async () => {
		const controller = new AbortController();
		const { fetch } = fakeFetch(() => streamResponse([delta('a'), finishChunk(), DONE]));
		const { out } = consume(make({ fetch }).stream!({ ...REQUEST, signal: controller.signal }));
		await tick(0);
		controller.abort();
		expect(out.error).toBeUndefined();
		expect(spies.rings[0]).toEqual({ record: 1, release: 1 });
	});

	it('given an iterator that was never started, when it is returned, then no request is made and nothing is leased', async () => {
		const { fetch, calls } = fakeFetch(() => streamResponse([delta('a'), DONE]));
		const iterator = make({ fetch }).stream!(REQUEST)[Symbol.asyncIterator]();
		await iterator.return?.();
		await tick(0);
		expect(calls).toHaveLength(0);
		expect(spies.rings[0]).toEqual({ record: 0, release: 0 });
		expect(vi.getTimerCount()).toBe(0);
	});

	it('given the consumer stops early, when return is called mid stream, then timers, listeners, lease and body are all released', async () => {
		const controller = new AbortController();
		const live = controlled();
		const { fetch } = fakeFetch(() => live.response);
		const iterator = make({
			fetch,
			firstByteTimeoutMs: 5000,
			idleTimeoutMs: 5000,
			timeoutMs: 60_000
		}).stream!({ ...REQUEST, signal: controller.signal })[Symbol.asyncIterator]();
		live.push(delta('a'));
		await iterator.next();
		await iterator.return?.();
		expectClean(controller.signal, spies.rings[0], 1);
		expect(live.state.cancelled).toBe(true);
	});

	it('given an abort in the same tick the last event is yielded, when the consumer pulls on, then it ends in a clean ABORTED or done and never both', async () => {
		const controller = new AbortController();
		const live = controlled();
		const { fetch } = fakeFetch(() => live.response);
		const iterator = make({ fetch }).stream!({ ...REQUEST, signal: controller.signal })[
			Symbol.asyncIterator
		]();
		live.push(delta('a'));
		live.push(finishChunk());
		live.push(DONE);
		live.end();
		await iterator.next();
		controller.abort();
		const outcomes: string[] = [];
		for (let step = 0; step < 4; step += 1) {
			try {
				const next = await iterator.next();
				outcomes.push(next.done ? 'end' : next.value.type);
				if (next.done) break;
			} catch (error) {
				outcomes.push((error as ProviderError).code);
				break;
			}
		}
		expect(outcomes).toEqual(['ABORTED']);
		expectClean(controller.signal, spies.rings[0], 1);
	});
});
