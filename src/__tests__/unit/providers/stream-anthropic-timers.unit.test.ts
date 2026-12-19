import { getEventListeners } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { anthropic } from '../../../lib/providers/anthropic.js';
import type { ProviderError } from '../../../lib/providers/errors.js';
import type {
	AnthropicOptions,
	ProviderEvent,
	ProviderRequest,
	ProviderStreamEvent
} from '../../../lib/providers/types.js';
import { text } from './stream-harness.js';
import {
	MESSAGE_STOP,
	PING,
	controlledStream,
	expectClean,
	fakeClient,
	jsonDelta,
	messageDelta,
	messageStart,
	textDelta,
	textStart,
	toolStart,
	turn,
	type FakeStream,
	type Reply
} from './anthropic-stream-harness.js';

vi.setConfig({ testTimeout: 60_000 });

const REQUEST: ProviderRequest = { messages: [{ role: 'user', content: 'Hello there' }] };
const OPEN = [messageStart(), textStart(0)];

function make(
	script: (index: number) => Reply | Promise<Reply>,
	options: Partial<AnthropicOptions> = {}
) {
	const fake = fakeClient((_, index) => script(index));
	const sink: ProviderEvent[] = [];
	const provider = anthropic({
		client: fake.client,
		onEvent: (item) => void sink.push(item),
		...options
	});
	return { ...fake, provider, sink };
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
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
});

describe('anthropic stream first chunk timer', () => {
	it('given a stream that sends nothing, when the first chunk timeout is N, then N minus one does not fire and N throws TIMEOUT with phase first_chunk', async () => {
		const live = controlledStream([], { end: 'stall' });
		const { provider, sink } = make(() => live, { firstByteTimeoutMs: 1000, timeoutMs: 60_000 });
		const { out } = consume(provider.stream!(REQUEST));
		await tick(999);
		expect(out.done).toBe(false);
		await tick(1);

		expect(out.done).toBe(true);
		expect(out.error?.code).toBe('TIMEOUT');
		expect(sink).toHaveLength(1);
		expect(sink[0]).toMatchObject({ outcome: 'timeout', phase: 'first_chunk', streamed: true });
		expectClean(undefined, live);
	});

	it('given a request whose response never arrives, when the first chunk timeout fires, then the call is aborted and the timeout has the same phase', async () => {
		const { provider, calls, sink } = make(() => 'hang', { firstByteTimeoutMs: 500 });
		const { out } = consume(provider.stream!(REQUEST));
		await tick(500);

		expect(out.error?.code).toBe('TIMEOUT');
		expect(sink[0].phase).toBe('first_chunk');
		expect(calls[0].options?.signal?.aborted).toBe(true);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('given a call that ignores the abort signal, when the first chunk timeout fires, then the stream ends at once and the late stream is closed when it finally arrives', async () => {
		const late = { late: controlledStream(turn(['too late'])), release: () => undefined };
		const { provider } = make(() => late, { firstByteTimeoutMs: 500 });
		const { out } = consume(provider.stream!(REQUEST));
		await tick(500);
		expect(out.error?.code).toBe('TIMEOUT');
		expect(late.late.state.returns).toBe(0);
		late.release();
		await tick(0);

		expect(late.late.state.returns).toBe(1);
		expect(late.late.state.iterators).toBe(1);
		expect(out.events).toEqual([]);
	});

	it('given only the message start, pings and empty deltas, when time passes, then the first chunk timer still fires', async () => {
		const live = controlledStream([messageStart(), PING, textStart(0), textDelta(0, '')], {
			end: 'stall'
		});
		const { provider } = make(() => live, { firstByteTimeoutMs: 1000, timeoutMs: 60_000 });
		const { out } = consume(provider.stream!(REQUEST));
		await tick(999);
		live.push(PING);
		await tick(1);

		expect(out.error?.code).toBe('TIMEOUT');
	});

	it.each([
		['a text delta', (live: FakeStream) => live.push(textDelta(0, 'hi'))],
		['a tool block start', (live: FakeStream) => live.push(toolStart(0, 'toolu_1', 'find_song'))],
		[
			'a usage bearing delta',
			(live: FakeStream) => live.push(messageDelta({ stopReason: null, output: 3 }))
		]
	])(
		'given %s just before the timeout, when more time passes, then the first chunk timer is cleared for good',
		async (_label, send) => {
			const live = controlledStream([...OPEN], { end: 'stall' });
			const { provider } = make(() => live, { firstByteTimeoutMs: 1000, timeoutMs: 60_000 });
			const { out } = consume(
				provider.stream!({
					...REQUEST,
					tools: [
						{ name: 'find_song', description: 'd', parameters: { type: 'object', properties: {} } }
					]
				})
			);
			await tick(999);
			send(live);
			await tick(30_000);

			expect(out.done).toBe(false);
			expect(out.error).toBeUndefined();
			await tick(30_001);
			expect(out.error?.code).toBe('TIMEOUT');
		}
	);

	it('given a first chunk timeout longer than the total timeout, when nothing arrives, then the total timer wins with phase total', async () => {
		const live = controlledStream([], { end: 'stall' });
		const { provider, sink } = make(() => live, { firstByteTimeoutMs: 5000, timeoutMs: 1000 });
		const { out } = consume(provider.stream!(REQUEST));
		await tick(1000);

		expect(out.error?.code).toBe('TIMEOUT');
		expect(sink[0].phase).toBe('total');
	});
});

describe('anthropic stream idle timer', () => {
	it('given a quiet stream after the first delta, when the idle timeout is N, then data at N minus one resets it and N without data throws TIMEOUT with phase idle', async () => {
		const live = controlledStream([...OPEN, textDelta(0, 'a')], { end: 'stall' });
		const { provider, sink } = make(() => live, { idleTimeoutMs: 1000, timeoutMs: 60_000 });
		const { out } = consume(provider.stream!(REQUEST));
		await tick(999);
		live.push(textDelta(0, 'b'));
		await tick(999);
		expect(out.done).toBe(false);
		await tick(1);

		expect(text(out.events)).toBe('ab');
		expect(out.error?.code).toBe('TIMEOUT');
		expect(sink[0].phase).toBe('idle');
		expectClean(undefined, live);
	});

	it('given pings inside the idle window, when they arrive, then they keep the connection alive', async () => {
		const live = controlledStream([...OPEN, textDelta(0, 'a')], { end: 'stall' });
		const { provider } = make(() => live, { idleTimeoutMs: 1000, timeoutMs: 60_000 });
		const { out } = consume(provider.stream!(REQUEST));
		for (let round = 0; round < 5; round += 1) {
			await tick(900);
			live.push(PING);
		}
		await tick(900);

		expect(out.done).toBe(false);
		await tick(100);
		expect(out.error?.code).toBe('TIMEOUT');
	});

	it('given a consumer that pauses between events, when it is slow, then the idle timer is not running and the stream resumes intact', async () => {
		const live = controlledStream([...OPEN, textDelta(0, 'a'), textDelta(0, 'b')], {
			end: 'stall'
		});
		const { provider } = make(() => live, { idleTimeoutMs: 500, timeoutMs: 600_000 });
		const iterator = provider.stream!(REQUEST)[Symbol.asyncIterator]();
		expect((await iterator.next()).value).toEqual({ type: 'delta', text: 'a' });
		await tick(10_000);
		expect((await iterator.next()).value).toEqual({ type: 'delta', text: 'b' });
		live.push(messageDelta({ output: 2 }));
		live.push(MESSAGE_STOP);
		const rest: string[] = [];
		for (let step = 0; step < 4; step += 1) {
			const next = await iterator.next();
			if (next.done) break;
			rest.push(next.value.type);
		}

		expect(rest).toEqual(['usage', 'done']);
	});

	it('given no idle option, when the stream goes quiet, then only the total timer applies', async () => {
		const live = controlledStream([...OPEN, textDelta(0, 'a')], { end: 'stall' });
		const { provider, sink } = make(() => live, { timeoutMs: 5000 });
		const { out } = consume(provider.stream!(REQUEST));
		await tick(4999);
		expect(out.done).toBe(false);
		await tick(1);

		expect(out.error?.code).toBe('TIMEOUT');
		expect(sink[0].phase).toBe('total');
	});
});

describe('anthropic stream total timer', () => {
	it('given a stream that keeps pinging forever, when the total timeout is N, then N minus one is alive and N throws TIMEOUT with phase total', async () => {
		const live = controlledStream([...OPEN, textDelta(0, 'a')], { end: 'stall' });
		const { provider, sink } = make(() => live, { timeoutMs: 2000, idleTimeoutMs: 500 });
		const { out } = consume(provider.stream!(REQUEST));
		for (let round = 0; round < 19; round += 1) {
			await tick(100);
			live.push(PING);
		}
		await tick(99);
		expect(out.done).toBe(false);
		await tick(1);

		expect(out.error?.code).toBe('TIMEOUT');
		expect(sink[0].phase).toBe('total');
		expect(text(out.events)).toBe('a');
	});

	it('given a consumer that stopped pulling, when the total timer fires, then the stream is closed at once and the next pull throws TIMEOUT', async () => {
		const live = controlledStream([...OPEN, textDelta(0, 'a'), textDelta(0, 'b')], {
			end: 'stall'
		});
		const { provider } = make(() => live, { timeoutMs: 2000 });
		const iterator = provider.stream!(REQUEST)[Symbol.asyncIterator]();
		await iterator.next();
		expect(live.state.returns).toBe(0);
		await tick(2000);

		expect(live.state.returns).toBe(1);
		expect(vi.getTimerCount()).toBe(0);
		await expect(iterator.next()).rejects.toMatchObject({ code: 'TIMEOUT' });
		expect(live.state.returns).toBe(1);
	});

	it('given a stream that finishes in time, when it ends, then no timer is left running', async () => {
		const live = controlledStream(turn(['a']));
		const { provider } = make(() => live, {
			timeoutMs: 5000,
			firstByteTimeoutMs: 1000,
			idleTimeoutMs: 500
		});
		const { out } = consume(provider.stream!(REQUEST));
		await tick(0);

		expect(out.error).toBeUndefined();
		expect(out.done).toBe(true);
		expectClean(undefined, live);
	});

	it('given repeated timeouts and successes on one provider, when they end, then no timers or listeners accumulate', async () => {
		const controller = new AbortController();
		const streams: FakeStream[] = [];
		const { provider } = make(
			(index) => {
				const live =
					index % 2 === 0 ? controlledStream(turn(['a'])) : controlledStream([], { end: 'stall' });
				streams.push(live);
				return live;
			},
			{ firstByteTimeoutMs: 100, timeoutMs: 1000 }
		);
		for (let round = 0; round < 10; round += 1) {
			const { out } = consume(provider.stream!({ ...REQUEST, signal: controller.signal }));
			await tick(1000);
			expect(out.done).toBe(true);
		}

		expect(vi.getTimerCount()).toBe(0);
		expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
		expect(streams.every((live) => live.state.returns === 1)).toBe(true);
	});
});

describe('anthropic stream abort at every phase', () => {
	it('given an abort while the SDK is loading, when it fires, then ABORTED is thrown and the request is never made', async () => {
		const controller = new AbortController();
		let finish: (value: unknown) => void = () => undefined;
		const loadSdk = vi.fn(() => new Promise<unknown>((resolve) => (finish = resolve)));
		const create = vi.fn();
		class FakeSdk {
			beta = { messages: { create } };
		}
		const provider = anthropic({ loadSdk });
		const { out } = consume(provider.stream!({ ...REQUEST, signal: controller.signal }));
		await tick(0);
		controller.abort();
		finish({ default: FakeSdk });
		await tick(0);

		expect(out.error?.code).toBe('ABORTED');
		expect(create).not.toHaveBeenCalled();
		expect(vi.getTimerCount()).toBe(0);
		expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
	});

	it('given an abort while the request is pending, when it fires, then ABORTED is thrown, the call signal is aborted and one aborted event is sent', async () => {
		const controller = new AbortController();
		const { provider, calls, sink } = make(() => 'hang', { firstByteTimeoutMs: 5000 });
		const { out } = consume(provider.stream!({ ...REQUEST, signal: controller.signal }));
		await tick(10);
		controller.abort();
		await tick(0);

		expect(out.error?.code).toBe('ABORTED');
		expect(calls[0].options?.signal?.aborted).toBe(true);
		expect(sink.map((item) => item.outcome)).toEqual(['aborted']);
		expectClean(controller.signal);
	});

	it('given an abort while the request ignores the signal, when it fires, then ABORTED is thrown at once and the late stream is closed once', async () => {
		const controller = new AbortController();
		const late = { late: controlledStream(turn(['x'])), release: () => undefined };
		const { provider } = make(() => late);
		const { out } = consume(provider.stream!({ ...REQUEST, signal: controller.signal }));
		await tick(10);
		controller.abort();
		await tick(0);
		expect(out.error?.code).toBe('ABORTED');
		late.release();
		await tick(0);

		expect(late.late.state.returns).toBe(1);
		expectClean(controller.signal);
	});

	it('given an abort after the request answered and before the first event, when it fires, then ABORTED is thrown and the stream is closed', async () => {
		const controller = new AbortController();
		const live = controlledStream([], { end: 'stall' });
		const { provider, calls } = make(() => live, { firstByteTimeoutMs: 5000, idleTimeoutMs: 5000 });
		const { out } = consume(provider.stream!({ ...REQUEST, signal: controller.signal }));
		await tick(10);
		controller.abort();
		await tick(0);

		expect(out.error?.code).toBe('ABORTED');
		expect(out.events).toEqual([]);
		expectClean(controller.signal, live);
		expect(calls[0].options?.signal?.aborted).toBe(true);
	});

	it('given an abort while the consumer awaits a mid stream read, when it fires, then the delta stays delivered and ABORTED follows with one call only', async () => {
		const controller = new AbortController();
		const live = controlledStream([...OPEN, textDelta(0, 'a')], { end: 'stall' });
		const { provider, calls } = make(() => live, { idleTimeoutMs: 5000 });
		const { out } = consume(provider.stream!({ ...REQUEST, signal: controller.signal }));
		await tick(10);
		controller.abort();
		await tick(0);

		expect(text(out.events)).toBe('a');
		expect(out.error?.code).toBe('ABORTED');
		expect(calls).toHaveLength(1);
		expectClean(controller.signal, live);
	});

	it('given an abort while the stream ignores the signal, when a read is pending, then ABORTED is still thrown and the stream is closed once', async () => {
		const controller = new AbortController();
		const live = controlledStream([...OPEN], { end: 'stall', ignoresSignal: true });
		const { provider } = make(() => live);
		const { out } = consume(provider.stream!({ ...REQUEST, signal: controller.signal }));
		await tick(10);
		controller.abort();
		await tick(0);

		expect(out.error?.code).toBe('ABORTED');
		expectClean(controller.signal, live);
	});

	it('given an abort while the consumer is suspended between events, when it next pulls, then it throws ABORTED and the stream was already closed', async () => {
		const controller = new AbortController();
		const live = controlledStream([...OPEN, textDelta(0, 'a'), textDelta(0, 'b')], {
			end: 'stall'
		});
		const { provider } = make(() => live);
		const iterator = provider.stream!({ ...REQUEST, signal: controller.signal })[
			Symbol.asyncIterator
		]();
		await iterator.next();
		controller.abort();
		expectClean(controller.signal, live);
		await expect(iterator.next()).rejects.toMatchObject({ code: 'ABORTED' });
		expect(live.state.returns).toBe(1);
	});

	it('given an abort after the stream completed, when it fires, then nothing changes', async () => {
		const controller = new AbortController();
		const live = controlledStream(turn(['a']));
		const { provider, sink } = make(() => live);
		const { out } = consume(provider.stream!({ ...REQUEST, signal: controller.signal }));
		await tick(0);
		controller.abort();

		expect(out.error).toBeUndefined();
		expect(sink.map((item) => item.outcome)).toEqual(['ok']);
		expectClean(controller.signal, live);
	});

	it('given an iterator that was never started, when it is returned, then no request is made and no timer is left', async () => {
		const { provider, calls } = make(() => controlledStream(turn(['a'])), { timeoutMs: 1000 });
		const iterator = provider.stream!(REQUEST)[Symbol.asyncIterator]();
		await iterator.return?.();
		await tick(2000);

		expect(calls).toHaveLength(0);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('given the consumer stops early, when return is called mid stream, then timers, listeners, the call signal and the stream are all released', async () => {
		const controller = new AbortController();
		const live = controlledStream([...OPEN, textDelta(0, 'a'), textDelta(0, 'b')], {
			end: 'stall'
		});
		const { provider, calls } = make(() => live, {
			firstByteTimeoutMs: 5000,
			idleTimeoutMs: 5000,
			timeoutMs: 60_000
		});
		const iterator = provider.stream!({ ...REQUEST, signal: controller.signal })[
			Symbol.asyncIterator
		]();
		await iterator.next();
		await iterator.return?.();

		expectClean(controller.signal, live);
		expect(calls[0].options?.signal?.aborted).toBe(true);
		await tick(120_000);
		expect(live.state.returns).toBe(1);
	});

	it('given an abort in the same tick the last event is yielded, when the consumer pulls on, then it ends in a clean ABORTED and never in done', async () => {
		const controller = new AbortController();
		const live = controlledStream(turn(['a']));
		const { provider } = make(() => live);
		const iterator = provider.stream!({ ...REQUEST, signal: controller.signal })[
			Symbol.asyncIterator
		]();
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
		expectClean(controller.signal, live);
	});

	it('given a read that fails right after the caller aborted, when the failure surfaces, then ABORTED wins over the failure mapping', async () => {
		const controller = new AbortController();
		const live = controlledStream([...OPEN, textDelta(0, 'a')], {
			end: 'stall',
			ignoresSignal: true
		});
		const { provider } = make(() => live, { idleTimeoutMs: 5000 });
		const { out } = consume(provider.stream!({ ...REQUEST, signal: controller.signal }));
		await tick(10);
		controller.abort();
		live.fail(Object.assign(new Error('boom'), { status: 500 }));
		await tick(0);

		expect(out.error?.code).toBe('ABORTED');
		expectClean(controller.signal, live);
	});

	it('given tool blocks streaming in, when an abort lands between fragments, then no partial tool call is emitted', async () => {
		const controller = new AbortController();
		const live = controlledStream(
			[messageStart(), toolStart(0, 'toolu_1', 'find_song'), jsonDelta(0, '{"que')],
			{ end: 'stall' }
		);
		const { provider } = make(() => live);
		const { out } = consume(
			provider.stream!({
				...REQUEST,
				signal: controller.signal,
				tools: [
					{ name: 'find_song', description: 'd', parameters: { type: 'object', properties: {} } }
				]
			})
		);
		await tick(10);
		controller.abort();
		await tick(0);

		expect(out.events).toEqual([]);
		expect(out.error?.code).toBe('ABORTED');
	});
});
