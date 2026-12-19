import { getEventListeners } from 'node:events';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatStreamEvent } from '../../../lib/core/types.js';
import { createSseStream } from '../../../lib/sveltekit/sse.js';
import type { SseFrame, SseStreamOptions, SseTimers } from '../../../lib/sveltekit/sse.js';
import {
	UNAVAILABLE_FRAME,
	controlledEvents,
	deltaOf,
	doneOf,
	errorOf,
	flushTurns,
	metaOf,
	parseEventStream,
	plainWire,
	seeded,
	settle,
	textReader,
	unhandledRejections
} from './sse-harness.js';
import type { ControlledEvents, TextReader } from './sse-harness.js';

vi.setConfig({ testTimeout: 30_000 });

const guard = unhandledRejections();
afterAll(() => {
	guard.stop();
});

const HEARTBEAT = ': keep-alive\n\n';

interface Rig {
	events: ControlledEvents;
	reader: TextReader;
	stream: ReadableStream<Uint8Array>;
}

function rig(overrides: Partial<SseStreamOptions> = {}, first: ChatStreamEvent = metaOf()): Rig {
	const events = controlledEvents();
	const stream = createSseStream({
		first,
		iterator: events,
		wire: plainWire,
		unavailable: UNAVAILABLE_FRAME,
		heartbeatMs: 1000,
		...overrides
	});
	return { events, reader: textReader(stream), stream };
}

function frameOf(name: string, data: unknown): string {
	return `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
}

beforeEach(() => {
	vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
});

afterEach(() => {
	vi.useRealTimers();
});

describe('createSseStream framing and pull', () => {
	it('given a first event and later events, when the consumer reads, then each read is one whole frame in order and the stream ends after done', async () => {
		const { events, reader } = rig();
		const first = await reader.read();
		const second = reader.read();
		events.push(deltaOf('hel'));
		events.push(deltaOf('lo'));
		const third = reader.read();
		const fourth = reader.read();
		events.push(doneOf('hello'));

		expect(first).toBe(frameOf('meta', { type: 'meta' }));
		expect(await second).toBe(frameOf('delta', { type: 'delta', text: 'hel' }));
		expect(await third).toBe(frameOf('delta', { type: 'delta', text: 'lo' }));
		expect(await fourth).toBe(frameOf('done', doneOf('hello')));
		expect(await reader.read()).toBeUndefined();
		expect(await reader.read()).toBeUndefined();
		expect(events.returned).toBe(1);
		expect(events.reads).toBe(3);
	});

	it('given a stream that was created and never read, when time passes, then the iterator is untouched and no timer is armed', async () => {
		const { events } = rig();

		await settle();
		vi.advanceTimersByTime(60_000);

		expect(events.reads).toBe(0);
		expect(events.returned).toBe(0);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('given a slow consumer and a fast producer, when events are queued, then the iterator is read once per consumer read and never ahead', async () => {
		const { events, reader } = rig();
		await reader.read();
		for (let index = 0; index < 50; index += 1) events.push(deltaOf(`d${index}`));
		await settle();

		expect(events.reads).toBe(0);

		for (let index = 0; index < 5; index += 1) {
			expect(await reader.read()).toBe(frameOf('delta', { type: 'delta', text: `d${index}` }));
		}
		await settle();

		expect(events.reads).toBe(5);
		expect(events.maxOutstanding).toBe(1);
	});

	it('given several reads issued at once, when events arrive, then they are served in order without duplicates and with one pending iterator read at a time', async () => {
		const { events, reader } = rig();
		await reader.read();
		const reads = [reader.read(), reader.read(), reader.read(), reader.read()];
		await flushTurns();
		events.push(deltaOf('a'));
		events.push(deltaOf('b'));
		events.push(deltaOf('c'));
		events.push(doneOf('abc'));

		const frames = await Promise.all(reads);

		expect(frames).toEqual([
			frameOf('delta', { type: 'delta', text: 'a' }),
			frameOf('delta', { type: 'delta', text: 'b' }),
			frameOf('delta', { type: 'delta', text: 'c' }),
			frameOf('done', doneOf('abc'))
		]);
		expect(events.maxOutstanding).toBe(1);
		expect(events.returned).toBe(1);
	});

	it('given an error event after the first event, when it is read, then it is the last frame, no done follows and the iterator is released once', async () => {
		const { events, reader } = rig();
		await reader.read();
		const pending = reader.read();
		events.push(errorOf());
		events.push(doneOf('late'));

		expect(await pending).toBe(frameOf('error', errorOf()));
		expect(await reader.read()).toBeUndefined();
		expect(events.returned).toBe(1);
		expect(events.reads).toBe(1);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('given a first event that is itself terminal, when it is read, then the stream is that one frame and then closed', async () => {
		const { events, reader } = rig({}, doneOf('only'));

		expect(await reader.read()).toBe(frameOf('done', doneOf('only')));
		expect(await reader.read()).toBeUndefined();
		expect(events.reads).toBe(0);
		expect(events.returned).toBe(1);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('given the wire function returns nothing for an event, when that event arrives, then it is skipped and the next one is delivered', async () => {
		const wire = (event: ChatStreamEvent): SseFrame | undefined =>
			event.type === 'sources' ? undefined : plainWire(event);
		const { events, reader } = rig({ wire });
		await reader.read();
		const pending = reader.read();
		events.push({ type: 'sources', sources: [] });
		events.push({ type: 'sources', sources: [] });
		events.push(deltaOf('after'));

		expect(await pending).toBe(frameOf('delta', { type: 'delta', text: 'after' }));
		expect(events.reads).toBe(3);
	});

	it('given the iterator ends without a terminal event, when the consumer reads on, then the stream closes and the iterator is released once', async () => {
		const { events, reader } = rig();
		await reader.read();
		const pending = reader.read();
		events.push(deltaOf('x'));
		events.end();

		expect(await pending).toBe(frameOf('delta', { type: 'delta', text: 'x' }));
		expect(await reader.read()).toBeUndefined();
		expect(events.returned).toBe(1);
		expect(vi.getTimerCount()).toBe(0);
	});
});

describe('createSseStream failures of the producer side', () => {
	it('given the iterator rejects between events, when the consumer reads, then the generic unavailable frame is the last one and the stream closes', async () => {
		const { events, reader } = rig();
		await reader.read();
		const pending = reader.read();
		events.fail(new Error('secret-detail-canary'));

		const frame = await pending;

		expect(frame).toBe(frameOf('error', UNAVAILABLE_FRAME.data));
		expect(frame).not.toContain('canary');
		expect(await reader.read()).toBeUndefined();
		expect(events.returned).toBe(1);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('given the iterator throws synchronously from next, when the consumer reads, then it is handled like a rejection', async () => {
		let returned = 0;
		const iterator: AsyncIterator<ChatStreamEvent> = {
			next(): Promise<IteratorResult<ChatStreamEvent>> {
				throw new Error('sync-secret-canary');
			},
			return(): Promise<IteratorResult<ChatStreamEvent>> {
				returned += 1;
				return Promise.resolve({ done: true, value: undefined });
			}
		};
		const reader = textReader(
			createSseStream({
				first: metaOf(),
				iterator,
				wire: plainWire,
				unavailable: UNAVAILABLE_FRAME,
				heartbeatMs: 0
			})
		);
		await reader.read();

		const frame = await reader.read();

		expect(frame).toBe(frameOf('error', UNAVAILABLE_FRAME.data));
		expect(await reader.read()).toBeUndefined();
		expect(returned).toBe(1);
	});

	it('given the wire function throws for an event, when it is read, then the unavailable frame replaces it and the stream closes', async () => {
		const wire = (event: ChatStreamEvent): SseFrame | undefined => {
			if (event.type === 'delta') throw new Error('wire-secret-canary');
			return plainWire(event);
		};
		const { events, reader } = rig({ wire });
		await reader.read();
		const pending = reader.read();
		events.push(deltaOf('boom'));

		const frame = await pending;

		expect(frame).toBe(frameOf('error', UNAVAILABLE_FRAME.data));
		expect(frame).not.toContain('canary');
		expect(await reader.read()).toBeUndefined();
		expect(events.returned).toBe(1);
	});

	it('given a payload JSON cannot encode, when it is read, then the unavailable frame replaces it and nothing partial is written', async () => {
		const wire = (event: ChatStreamEvent): SseFrame | undefined =>
			event.type === 'delta'
				? { name: 'delta', data: { big: 10n }, last: false }
				: plainWire(event);
		const { events, reader } = rig({ wire });
		await reader.read();
		const pending = reader.read();
		events.push(deltaOf('x'));

		const frame = await pending;

		expect(frame).toBe(frameOf('error', UNAVAILABLE_FRAME.data));
		expect(parseEventStream(frame ?? '').incomplete).toBe(false);
		expect(await reader.read()).toBeUndefined();
	});

	it('given a rejection that arrives after the consumer cancelled, when it settles, then it is swallowed without an unhandled rejection', async () => {
		const before = guard.seen.length;
		let rejectRead: (error: unknown) => void = () => undefined;
		let returned = 0;
		const iterator: AsyncIterator<ChatStreamEvent> = {
			next(): Promise<IteratorResult<ChatStreamEvent>> {
				return new Promise<IteratorResult<ChatStreamEvent>>((_resolve, reject) => {
					rejectRead = reject;
				});
			},
			return(): Promise<IteratorResult<ChatStreamEvent>> {
				returned += 1;
				return Promise.resolve({ done: true, value: undefined });
			}
		};
		const reader = textReader(
			createSseStream({
				first: metaOf(),
				iterator,
				wire: plainWire,
				unavailable: UNAVAILABLE_FRAME,
				heartbeatMs: 1000
			})
		);
		await reader.read();
		const pending = reader.read();
		await flushTurns();
		await reader.cancel();

		rejectRead(new Error('late failure'));
		await pending;
		await settle();

		expect(returned).toBe(1);
		expect(guard.seen).toHaveLength(before);
	});
});

describe('createSseStream release failures', () => {
	function releasing(behaviour: 'throws' | 'rejects'): {
		iterator: AsyncIterator<ChatStreamEvent>;
		calls: () => number;
	} {
		let calls = 0;
		const iterator: AsyncIterator<ChatStreamEvent> = {
			next(): Promise<IteratorResult<ChatStreamEvent>> {
				return new Promise<IteratorResult<ChatStreamEvent>>(() => undefined);
			},
			return(): Promise<IteratorResult<ChatStreamEvent>> {
				calls += 1;
				if (behaviour === 'throws') throw new Error('return-secret-canary');
				return Promise.reject(new Error('return-secret-canary'));
			}
		};
		return { iterator, calls: () => calls };
	}

	it.each(['throws', 'rejects'] as const)(
		'given an iterator whose return %s, when the consumer cancels, then cancel still resolves, the release was tried once and nothing is unhandled',
		async (behaviour) => {
			const before = guard.seen.length;
			const { iterator, calls } = releasing(behaviour);
			const reader = textReader(
				createSseStream({
					first: metaOf(),
					iterator,
					wire: plainWire,
					unavailable: UNAVAILABLE_FRAME,
					heartbeatMs: 1000
				})
			);
			await reader.read();
			const waiting = reader.read();
			await flushTurns();

			await reader.cancel();
			await settle();

			expect(await waiting).toBeUndefined();
			expect(calls()).toBe(1);
			expect(vi.getTimerCount()).toBe(0);
			expect(guard.seen).toHaveLength(before);
		}
	);

	it('given an iterator without a return method, when the stream ends, then it closes cleanly', async () => {
		const iterator: AsyncIterator<ChatStreamEvent> = {
			next(): Promise<IteratorResult<ChatStreamEvent>> {
				return Promise.resolve({ done: true, value: undefined });
			}
		};
		const reader = textReader(
			createSseStream({
				first: metaOf(),
				iterator,
				wire: plainWire,
				unavailable: UNAVAILABLE_FRAME,
				heartbeatMs: 0
			})
		);

		expect(await reader.read()).toBe(frameOf('meta', { type: 'meta' }));
		expect(await reader.read()).toBeUndefined();
	});
});

describe('createSseStream heartbeat', () => {
	it('given a pending read, when the interval elapses, then one heartbeat comment is written, repeatedly, and events still follow whole', async () => {
		const { events, reader } = rig({ heartbeatMs: 1000 });
		await reader.read();
		const first = reader.read();
		await flushTurns();

		vi.advanceTimersByTime(1000);

		expect(await first).toBe(HEARTBEAT);
		const second = reader.read();
		await flushTurns();
		vi.advanceTimersByTime(1000);
		expect(await second).toBe(HEARTBEAT);
		const third = reader.read();
		events.push(deltaOf('real'));
		expect(await third).toBe(frameOf('delta', { type: 'delta', text: 'real' }));
		expect(events.reads).toBe(1);
		expect(events.maxOutstanding).toBe(1);
	});

	it('given a heartbeat and a still pending iterator read, when the event finally arrives, then the same read is used and no event is lost or duplicated', async () => {
		const { events, reader } = rig({ heartbeatMs: 500 });
		await reader.read();
		const frames: Array<Promise<string | undefined>> = [];
		frames.push(reader.read());
		await flushTurns();
		vi.advanceTimersByTime(500);
		await frames[0];
		frames.push(reader.read());
		await flushTurns();
		vi.advanceTimersByTime(500);
		await frames[1];
		frames.push(reader.read());
		events.push(deltaOf('once'));

		expect(await frames[2]).toBe(frameOf('delta', { type: 'delta', text: 'once' }));
		expect(events.reads).toBe(1);
	});

	it('given ticks while no read is pending, when the consumer reads later, then no stale heartbeats are queued', async () => {
		const { events, reader } = rig({ heartbeatMs: 1000 });
		await reader.read();
		const warm = reader.read();
		await flushTurns();
		vi.advanceTimersByTime(1000);
		await warm;

		vi.advanceTimersByTime(10_000);
		const pending = reader.read();
		await flushTurns();
		events.push(deltaOf('fresh'));

		expect(await pending).toBe(frameOf('delta', { type: 'delta', text: 'fresh' }));
	});

	it('given heartbeatMs 0, when the stream is read, then no timer is ever created and an idle read stays pending', async () => {
		const { events, reader } = rig({ heartbeatMs: 0 });
		await reader.read();
		const pending = reader.read();
		await flushTurns();

		vi.advanceTimersByTime(600_000);
		expect(vi.getTimerCount()).toBe(0);
		events.push(doneOf('ok'));

		expect(await pending).toBe(frameOf('done', doneOf('ok')));
	});

	it('given no heartbeat option, when time passes, then the default of 15000 ms applies', async () => {
		const events = controlledEvents();
		const reader = textReader(
			createSseStream({
				first: metaOf(),
				iterator: events,
				wire: plainWire,
				unavailable: UNAVAILABLE_FRAME
			})
		);
		await reader.read();
		const pending = reader.read();
		await flushTurns();

		vi.advanceTimersByTime(14_999);
		expect(vi.getTimerCount()).toBe(1);
		let settled = false;
		void pending.then(() => {
			settled = true;
		});
		await flushTurns();
		expect(settled).toBe(false);
		vi.advanceTimersByTime(1);

		expect(await pending).toBe(HEARTBEAT);
	});

	it('given the timer is armed at the first read, when the stream finishes by done, error, end or failure, then it is cleared exactly once', async () => {
		for (const finish of [
			(events: ControlledEvents) => events.push(doneOf('x')),
			(events: ControlledEvents) => events.push(errorOf()),
			(events: ControlledEvents) => events.end(),
			(events: ControlledEvents) => events.fail(new Error('x'))
		]) {
			const { events, reader } = rig();
			await reader.read();
			const pending = reader.read();
			await flushTurns();
			expect(vi.getTimerCount()).toBe(1);
			finish(events);
			await pending;
			await reader.read();

			expect(vi.getTimerCount()).toBe(0);
			expect(events.returned).toBe(1);
		}
	});

	it('given injected timers, when the stream runs and finishes, then setInterval gets the interval once and clearInterval gets the same handle once', async () => {
		const handler: { current: (() => void) | undefined } = { current: undefined };
		const handle = { id: 'timer-handle' };
		const setIntervalSpy = vi.fn((fn: () => void, ms: number): unknown => {
			handler.current = fn;
			void ms;
			return handle;
		});
		const clearIntervalSpy = vi.fn((value: unknown): void => {
			void value;
		});
		const timers: SseTimers = { setInterval: setIntervalSpy, clearInterval: clearIntervalSpy };
		const { events, reader } = rig({ timers, heartbeatMs: 250 });
		await reader.read();
		const pending = reader.read();
		await flushTurns();

		handler.current?.();
		expect(await pending).toBe(HEARTBEAT);
		const last = reader.read();
		events.push(doneOf('done'));
		await last;

		expect(setIntervalSpy).toHaveBeenCalledTimes(1);
		expect(setIntervalSpy.mock.calls[0][1]).toBe(250);
		expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
		expect(clearIntervalSpy).toHaveBeenCalledWith(handle);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('given seeded schedules of pushes, ticks and reads, when the output is parsed, then every event is whole, in order, and heartbeats only sit between events', async () => {
		for (let seed = 1; seed <= 24; seed += 1) {
			const random = seeded(seed);
			const { events, reader } = rig({ heartbeatMs: 100 });
			const sent: string[] = [];
			let output = (await reader.read()) ?? '';
			let queued = 0;
			let outstanding = 0;
			const reads: Array<Promise<string | undefined>> = [];
			for (let step = 0; step < 60; step += 1) {
				const roll = random();
				if (roll < 0.4) {
					events.push(deltaOf(`e${seed}-${step}`));
					sent.push(`e${seed}-${step}`);
					queued += 1;
				} else if (roll < 0.7) {
					vi.advanceTimersByTime(100);
				} else if (outstanding < 6) {
					outstanding += 1;
					reads.push(reader.read());
				}
				if (random() < 0.3) await flushTurns(5);
			}
			events.push(doneOf('end'));
			while (outstanding < queued + 2) {
				outstanding += 1;
				reads.push(reader.read());
			}
			const chunks = await Promise.all(reads);
			output += chunks.filter((chunk): chunk is string => chunk !== undefined).join('');
			await reader.cancel();

			const parsed = parseEventStream(output);
			expect(parsed.incomplete, `seed ${seed}`).toBe(false);
			expect(
				output.split('\n\n').every((part) => part === '' || /^(event: |: )/.test(part)),
				`seed ${seed}`
			).toBe(true);
			const deltas = parsed.events
				.filter((event) => event.event === 'delta')
				.map((event) => (JSON.parse(event.data) as { text: string }).text);
			expect(deltas, `seed ${seed}`).toEqual(sent.slice(0, deltas.length));
			expect(events.maxOutstanding, `seed ${seed}`).toBe(1);
			expect(vi.getTimerCount(), `seed ${seed}`).toBe(0);
			expect(events.returned, `seed ${seed}`).toBe(1);
		}
	});
});

describe('createSseStream disconnect matrix', () => {
	it('given a cancel before the first read, when the consumer cancels, then the iterator is released once and no timer was ever armed', async () => {
		const { events, reader } = rig();

		await reader.cancel('gone');

		expect(events.returned).toBe(1);
		expect(events.reads).toBe(0);
		expect(vi.getTimerCount()).toBe(0);
		expect(await reader.read()).toBeUndefined();
	});

	it('given a cancel between events, when the consumer cancels, then the iterator is released once and the timer is cleared', async () => {
		const { events, reader } = rig();
		await reader.read();
		const pending = reader.read();
		events.push(deltaOf('one'));
		await pending;
		expect(vi.getTimerCount()).toBe(1);

		await reader.cancel();

		expect(events.returned).toBe(1);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('given a cancel while a pull waits for the iterator, when it is cancelled, then the waiting read ends, the iterator is released and late events are ignored', async () => {
		const { events, reader } = rig();
		await reader.read();
		const pending = reader.read();
		await flushTurns();

		await reader.cancel();
		events.push(deltaOf('late'));

		expect(await pending).toBeUndefined();
		expect(events.returned).toBe(1);
		expect(vi.getTimerCount()).toBe(0);
		expect(await reader.read()).toBeUndefined();
	});

	it('given a cancel right after a heartbeat tick, when the stream is cancelled, then nothing more is written and the timer is gone', async () => {
		const { events, reader } = rig({ heartbeatMs: 100 });
		await reader.read();
		const pending = reader.read();
		await flushTurns();
		vi.advanceTimersByTime(100);
		expect(await pending).toBe(HEARTBEAT);

		await reader.cancel();
		vi.advanceTimersByTime(10_000);

		expect(events.returned).toBe(1);
		expect(vi.getTimerCount()).toBe(0);
		expect(await reader.read()).toBeUndefined();
	});

	it('given cancel is called twice or after the stream ended, when it settles, then the iterator was released exactly once', async () => {
		const first = rig();
		await first.reader.read();
		await first.reader.cancel();
		await first.reader.cancel();
		expect(first.events.returned).toBe(1);

		const second = rig();
		await second.reader.read();
		const pending = second.reader.read();
		second.events.push(doneOf('x'));
		await pending;
		await second.reader.cancel();
		expect(second.events.returned).toBe(1);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('given the request signal aborts between events, when it fires, then the stream ends without an error frame, the iterator is released once and the listener is gone', async () => {
		const controller = new AbortController();
		const { events, reader } = rig({ signal: controller.signal });
		await reader.read();
		const warm = reader.read();
		events.push(deltaOf('one'));
		await warm;
		const pending = reader.read();
		await flushTurns();

		controller.abort(new Error('private-reason-canary'));

		expect(await pending).toBeUndefined();
		expect(await reader.read()).toBeUndefined();
		expect(events.returned).toBe(1);
		expect(vi.getTimerCount()).toBe(0);
		expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
	});

	it('given the request signal aborts before the first read, when the consumer reads, then the stream is already closed and no timer is armed', async () => {
		const controller = new AbortController();
		const { events, reader } = rig({ signal: controller.signal });

		controller.abort();

		expect(await reader.read()).toBeUndefined();
		expect(events.returned).toBe(1);
		expect(vi.getTimerCount()).toBe(0);
		expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
	});

	it('given a signal that was aborted before the stream was created, when it is created and read, then it ends at once and releases the iterator once', async () => {
		const controller = new AbortController();
		controller.abort();
		const { events, reader } = rig({ signal: controller.signal });

		expect(await reader.read()).toBeUndefined();
		expect(events.returned).toBe(1);
		expect(events.reads).toBe(0);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('given the signal aborts while a pull waits and a heartbeat is armed, when it fires, then the pending read ends and the timer is cleared', async () => {
		const controller = new AbortController();
		const { events, reader } = rig({ signal: controller.signal, heartbeatMs: 100 });
		await reader.read();
		const pending = reader.read();
		await flushTurns();
		expect(vi.getTimerCount()).toBe(1);

		controller.abort();

		expect(await pending).toBeUndefined();
		expect(vi.getTimerCount()).toBe(0);
		expect(events.returned).toBe(1);
	});

	it('given the signal aborts after done, when it fires, then nothing changes: no second release, no error', async () => {
		const controller = new AbortController();
		const { events, reader } = rig({ signal: controller.signal });
		await reader.read();
		const pending = reader.read();
		events.push(doneOf('x'));
		await pending;
		expect(await reader.read()).toBeUndefined();

		controller.abort();
		await settle();

		expect(events.returned).toBe(1);
		expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
	});

	it('given a signal that never aborts, when the stream finishes normally, then no abort listener stays on it', async () => {
		const controller = new AbortController();
		const { events, reader } = rig({ signal: controller.signal });
		expect(getEventListeners(controller.signal, 'abort')).toHaveLength(1);
		await reader.read();
		const pending = reader.read();
		events.push(doneOf('x'));
		await pending;

		expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
	});

	it('given a cancel and an abort in the same turn, when both fire, then the iterator is still released exactly once', async () => {
		const controller = new AbortController();
		const { events, reader } = rig({ signal: controller.signal });
		await reader.read();
		const pending = reader.read();
		await flushTurns();

		const cancelled = reader.cancel();
		controller.abort();
		await cancelled;
		await pending;

		expect(events.returned).toBe(1);
		expect(vi.getTimerCount()).toBe(0);
	});
});
