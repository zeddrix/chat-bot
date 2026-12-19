import { getEventListeners } from 'node:events';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatEvent } from '../../../lib/core/types.js';
import { createSvelteKitChatHandler } from '../../../lib/sveltekit/handler.js';
import { MAX_SSE_HEARTBEAT_MS } from '../../../lib/sveltekit/sse.js';
import type { SvelteKitSseOptions } from '../../../lib/sveltekit/sse.js';
import { controlledStream, doneEvent, probeStream, textDelta } from '../core/stream-harness.js';
import type { ControlledStream, GenerateStreamProbe } from '../core/stream-harness.js';
import { NOW, SSE_ACCEPT, build, post, readerOf, respond } from './sse-handler-harness.js';
import { flushTurns, parseEventStream, settle, unhandledRejections, until } from './sse-harness.js';

vi.setConfig({ testTimeout: 30_000 });

const guard = unhandledRejections();
afterAll(() => {
	guard.stop();
});

beforeEach(() => {
	vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
});

afterEach(() => {
	vi.useRealTimers();
});

interface Session {
	source: ControlledStream;
	probe: GenerateStreamProbe;
	controller: AbortController;
	request: Request;
	events: ChatEvent[];
	pending: Promise<Response>;
}

function open(heartbeat: SvelteKitSseOptions | undefined = undefined): Session {
	const source = controlledStream();
	const probe = probeStream(() => source);
	const events: ChatEvent[] = [];
	const controller = new AbortController();
	const request = post({ message: 'hi' }, SSE_ACCEPT, controller.signal);
	const { handle } = build({
		generateStream: probe.generateStream,
		onEvent: (event: ChatEvent) => void events.push(event),
		...(heartbeat ? { sse: heartbeat } : {})
	});
	return { source, probe, controller, request, events, pending: respond(handle, request) };
}

async function started(session: Session, first = 'a'): Promise<ReturnType<typeof readerOf>> {
	await until(() => session.probe.inputs.length === 1);
	session.source.push(textDelta(first));
	const reader = readerOf(await session.pending);
	await reader.read();
	await reader.read();
	return reader;
}

function kinds(events: ChatEvent[]): string[] {
	return events.map((event) => event.kind);
}

describe('SSE disconnect matrix through the handler', () => {
	it('given a client that leaves before the first event, when the signal aborts, then the answer is the 503 JSON failure and the provider is aborted and released', async () => {
		const session = open();
		await until(() => session.probe.inputs.length === 1);

		session.controller.abort(new Error('reason-canary'));
		const response = await session.pending;
		const text = await response.text();

		expect(response.status).toBe(503);
		expect(response.headers.get('content-type')).toBe('application/json');
		expect(text).not.toContain('canary');
		expect(session.probe.inputs[0].signal?.aborted).toBe(true);
		expect(session.source.returned).toBe(1);
		expect(kinds(session.events)).toEqual(['unavailable']);
		expect(getEventListeners(session.request.signal, 'abort')).toHaveLength(0);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('given a client that leaves between events, when the signal aborts, then the stream ends quietly, the provider is aborted and released once and nothing leaks', async () => {
		const session = open({ heartbeatMs: 1000 });
		const reader = await started(session);
		const waiting = reader.read();
		await flushTurns();
		expect(vi.getTimerCount()).toBe(1);

		session.controller.abort(new Error('reason-canary'));
		const rest = await waiting;
		await until(() => session.events.length > 0 && session.source.returned > 0);

		expect(rest).toBeUndefined();
		expect(session.probe.inputs[0].signal?.aborted).toBe(true);
		expect(session.source.returned).toBe(1);
		expect(kinds(session.events)).toEqual(['unavailable']);
		expect(vi.getTimerCount()).toBe(0);
		expect(getEventListeners(session.request.signal, 'abort')).toHaveLength(0);
		await settle();
	});

	it('given a client that leaves while a heartbeat is the last thing sent, when the signal aborts, then no further frame is written and the timer is gone', async () => {
		const session = open({ heartbeatMs: 1000 });
		const reader = await started(session);
		const waiting = reader.read();
		await flushTurns();
		vi.advanceTimersByTime(1000);
		expect(await waiting).toBe(': keep-alive\n\n');

		session.controller.abort();

		expect(await reader.read()).toBeUndefined();
		await until(() => session.source.returned > 0);
		expect(vi.getTimerCount()).toBe(0);
		expect(session.source.returned).toBe(1);
	});

	it('given a consumer that cancels while a pull waits for the provider, when cancel runs, then the provider is aborted and released once and one unavailable event is reported', async () => {
		const session = open({ heartbeatMs: 1000 });
		const reader = await started(session);
		const waiting = reader.read();
		await flushTurns();

		await reader.cancel('socket closed');
		await waiting;
		await until(() => session.events.length > 0 && session.source.returned > 0);

		expect(session.probe.inputs[0].signal?.aborted).toBe(true);
		expect(session.source.returned).toBe(1);
		expect(kinds(session.events)).toEqual(['unavailable']);
		expect(vi.getTimerCount()).toBe(0);
		expect(getEventListeners(session.request.signal, 'abort')).toHaveLength(0);
	});

	it('given a consumer that cancels before reading anything, when cancel runs, then the provider is released and no timer was armed', async () => {
		const session = open({ heartbeatMs: 1000 });
		await until(() => session.probe.inputs.length === 1);
		session.source.push(textDelta('a'));
		const reader = readerOf(await session.pending);

		await reader.cancel();
		await until(() => session.events.length > 0 && session.source.returned > 0);

		expect(session.source.returned).toBe(1);
		expect(session.probe.inputs[0].signal?.aborted).toBe(true);
		expect(vi.getTimerCount()).toBe(0);
		expect(getEventListeners(session.request.signal, 'abort')).toHaveLength(0);
	});

	it('given a response that finished with done, when the client aborts afterwards, then nothing changes: one completed event, one release, no listener', async () => {
		const session = open();
		const reader = await started(session);
		session.source.push(doneEvent());
		const rest = await reader.readAll();
		expect(rest).toContain('event: done');

		session.controller.abort();
		await settle();

		expect(kinds(session.events)).toEqual(['completed']);
		expect(session.source.returned).toBe(1);
		expect(getEventListeners(session.request.signal, 'abort')).toHaveLength(0);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('given a stream that failed after its first event, when it ends, then the timer is cleared and the provider released once', async () => {
		const session = open({ heartbeatMs: 1000 });
		const reader = await started(session);
		const waiting = reader.read();
		await flushTurns();

		session.source.fail(new Error('upstream died'));
		const frame = await waiting;

		expect(frame).toContain('event: error');
		expect(await reader.read()).toBeUndefined();
		expect(session.source.returned).toBe(1);
		expect(vi.getTimerCount()).toBe(0);
		expect(kinds(session.events)).toEqual(['unavailable']);
	});

	it('given two clients on one handler, when one of them cancels, then the other still receives its whole answer', async () => {
		const sourceA = controlledStream();
		const sourceB = controlledStream();
		const sources = [sourceA, sourceB];
		const probe = probeStream((_input, call) => sources[call]);
		const { handle } = build({ generateStream: probe.generateStream });
		const first = respond(handle, post({ message: 'one' }));
		const second = respond(handle, post({ message: 'two' }));
		await until(() => probe.inputs.length === 2);
		sourceA.push(textDelta('A1'));
		sourceB.push(textDelta('B1'));
		const readerA = readerOf(await first);
		const readerB = readerOf(await second);
		await readerA.read();
		await readerA.read();
		await readerB.read();
		await readerB.read();

		await readerA.cancel();
		await until(() => sourceA.returned > 0);
		expect(probe.inputs[1].signal?.aborted).toBe(false);
		sourceB.push(textDelta('B2'));
		sourceB.push(doneEvent());
		const rest = await readerB.readAll();

		expect(parseEventStream(rest).events.map((event) => event.event)).toEqual(['delta', 'done']);
		expect(rest).toContain('B1B2');
		expect(sourceA.returned).toBe(1);
		expect(sourceB.returned).toBe(1);
	});

	it('given a request without an abort signal, when it streams, then it completes with only the pipeline own signal', async () => {
		const source = controlledStream();
		const probe = probeStream(() => source);
		const { handle } = build({ generateStream: probe.generateStream });
		const stub = {
			headers: new Headers({ accept: 'text/event-stream' }),
			json: async () => ({ message: 'hi' })
		};
		const pending = handle({
			request: stub,
			locals: {},
			getClientAddress: () => '192.0.2.1'
		} as unknown as Parameters<typeof handle>[0]) as Promise<Response>;
		await until(() => probe.inputs.length === 1);
		source.push(textDelta('ok'));
		source.push(doneEvent());

		const text = await (await pending).text();

		expect(parseEventStream(text).events.map((event) => event.event)).toEqual([
			'meta',
			'delta',
			'done'
		]);
		expect(probe.inputs[0].signal).toBeInstanceOf(AbortSignal);
	});

	it('given all of the above, when the test file ends, then no rejection went unhandled', async () => {
		await settle();

		expect(guard.seen).toEqual([]);
	});
});

describe('SSE heartbeat through the handler', () => {
	it('given the default options, when the provider is silent after the first event, then a heartbeat comment follows after 15000 ms and the answer still arrives whole', async () => {
		const session = open();
		const reader = await started(session);
		const waiting = reader.read();
		await flushTurns();

		vi.advanceTimersByTime(14_999);
		expect(vi.getTimerCount()).toBe(1);
		vi.advanceTimersByTime(1);

		expect(await waiting).toBe(': keep-alive\n\n');
		session.source.push(textDelta('b'));
		session.source.push(doneEvent());
		const rest = await reader.readAll();
		expect(rest).toBe(
			'event: delta\ndata: {"text":"b"}\n\nevent: done\ndata: {"success":true,"message":"ab"}\n\n'
		);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('given heartbeatMs 0, when the provider is silent, then no timer exists and no comment is written', async () => {
		const session = open({ heartbeatMs: 0 });
		const reader = await started(session);
		const waiting = reader.read();
		await flushTurns();

		vi.advanceTimersByTime(3_600_000);
		session.source.push(doneEvent());

		expect(vi.getTimerCount()).toBe(0);
		expect(await waiting).toBe('event: done\ndata: {"success":true,"message":"a"}\n\n');
	});

	it('given injected timers, when the stream runs through the handler, then they replace the global timers', async () => {
		const handler: { current: (() => void) | undefined } = { current: undefined };
		const setIntervalSpy = vi.fn((fn: () => void, ms: number): unknown => {
			handler.current = fn;
			return { ms };
		});
		const clearIntervalSpy = vi.fn((value: unknown): void => void value);
		const session = open({
			heartbeatMs: 321,
			timers: { setInterval: setIntervalSpy, clearInterval: clearIntervalSpy }
		});
		const reader = await started(session);
		const waiting = reader.read();
		await flushTurns();

		handler.current?.();
		expect(await waiting).toBe(': keep-alive\n\n');
		session.source.push(doneEvent());
		await reader.readAll();

		expect(setIntervalSpy).toHaveBeenCalledTimes(1);
		expect(setIntervalSpy.mock.calls[0][1]).toBe(321);
		expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
		expect(clearIntervalSpy).toHaveBeenCalledWith({ ms: 321 });
		expect(vi.getTimerCount()).toBe(0);
	});

	it('given many ticks with a slow consumer, when it reads at last, then at most one heartbeat sits between whole events and the output parses clean', async () => {
		const session = open({ heartbeatMs: 10 });
		const reader = await started(session);
		const chunks: string[] = [];
		for (let round = 0; round < 5; round += 1) {
			const waiting = reader.read();
			await flushTurns();
			vi.advanceTimersByTime(10);
			chunks.push((await waiting) ?? '');
			vi.advanceTimersByTime(1000);
		}
		session.source.push(textDelta('tail'));
		session.source.push(doneEvent());
		chunks.push(await reader.readAll());

		const parsed = parseEventStream(chunks.join(''));
		expect(parsed.incomplete).toBe(false);
		expect(parsed.comments).toHaveLength(5);
		expect(parsed.events.map((event) => event.event)).toEqual(['delta', 'done']);
	});
});

describe('SSE options validation', () => {
	const generate = async (): Promise<{ text: string }> => ({ text: 'ok' });

	it.each([
		['a negative interval', { heartbeatMs: -1 }],
		['a fractional interval', { heartbeatMs: 1.5 }],
		['NaN', { heartbeatMs: Number.NaN }],
		['Infinity', { heartbeatMs: Number.POSITIVE_INFINITY }],
		['a string interval', { heartbeatMs: '1000' }],
		['an interval over the timer limit', { heartbeatMs: MAX_SSE_HEARTBEAT_MS + 1 }],
		['timers without functions', { timers: {} }],
		['timers with only setInterval', { timers: { setInterval: () => 1 } }],
		['timers with only clearInterval', { timers: { clearInterval: () => undefined } }],
		['timers that are not an object', { timers: 5 }],
		['sse as a number', 5],
		['sse as null', null],
		['sse as an array', []]
	])('given %s, when the handler is created, then it throws a TypeError', (_label, sse) => {
		expect(() =>
			createSvelteKitChatHandler({ generate, now: () => NOW, sse: sse as never })
		).toThrow(TypeError);
	});

	it.each([
		['no options', {}],
		['heartbeat disabled', { heartbeatMs: 0 }],
		['the largest interval', { heartbeatMs: MAX_SSE_HEARTBEAT_MS }],
		['custom timers', { timers: { setInterval: () => 1, clearInterval: () => undefined } }]
	])('given %s, when the handler is created, then it is accepted', (_label, sse) => {
		expect(() => createSvelteKitChatHandler({ generate, now: () => NOW, sse })).not.toThrow();
	});

	it('given no sse option at all, when a handler is created, then legacy configs stay valid', () => {
		expect(() => createSvelteKitChatHandler({ generate, now: () => NOW })).not.toThrow();
	});
});
