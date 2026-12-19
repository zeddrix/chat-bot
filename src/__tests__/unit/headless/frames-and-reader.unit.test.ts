import { describe, expect, it } from 'vitest';
import { createSseFrameParser } from '$lib/stream/sse-frames.js';
import type {
	ClientSseFrame,
	SseFrameParser,
	SseFrameParserOptions
} from '$lib/stream/sse-frames.js';
import { readWireEvents } from '$lib/stream/reader.js';
import {
	StreamProtocolError,
	parseWireEvent,
	readDonePayload,
	readErrorPayload
} from '$lib/stream/wire.js';
import type {
	StreamWireEvent,
	WireDelta,
	WireDone,
	WireError,
	WireMeta,
	WireSources,
	WireTool
} from '$lib/stream/wire.js';
import {
	bodyOfChunks,
	bytes,
	controlledBody,
	doneData,
	errorData,
	frame,
	seeded,
	splitBytes,
	tick
} from './harness.js';

function parseAll(chunks: string[], options?: SseFrameParserOptions): ClientSseFrame[] {
	const parser: SseFrameParser = createSseFrameParser(options);
	return chunks.flatMap((chunk) => parser.push(chunk));
}

async function collect(
	body: ReadableStream<Uint8Array>,
	signal?: AbortSignal
): Promise<StreamWireEvent[]> {
	const events: StreamWireEvent[] = [];
	for await (const event of readWireEvents(body, signal)) events.push(event);
	return events;
}

const SAMPLE =
	frame('meta', { sessionToken: 'tok', remaining: 4 }) +
	': keep-alive\n\n' +
	frame('delta', { text: 'Héllo 😀 世界' }) +
	frame('tool', { name: 'lookup', ok: true }) +
	frame('sources', { sources: [{ marker: 1, id: 'a', title: 'A' }] }) +
	frame('done', doneData({ message: 'Héllo 😀 世界!', remaining: 3 }));

describe('createSseFrameParser', () => {
	it('given one complete frame, when it is pushed, then one frame with its event name and data line is returned', () => {
		expect(parseAll(['event: delta\ndata: {"text":"a"}\n\n'])).toStrictEqual([
			{ event: 'delta', data: '{"text":"a"}' }
		]);
	});

	it('given LF, CRLF, CR and mixed line endings, when frames are pushed, then each ending terminates lines and frames the same way', () => {
		const lf = 'event: a\ndata: 1\n\nevent: b\ndata: 2\n\n';
		const crlf = 'event: a\r\ndata: 1\r\n\r\nevent: b\r\ndata: 2\r\n\r\n';
		const cr = 'event: a\rdata: 1\r\revent: b\rdata: 2\r\r';
		const mixed = 'event: a\r\ndata: 1\n\revent: b\ndata: 2\r\n\r\n';
		const expected = [
			{ event: 'a', data: '1' },
			{ event: 'b', data: '2' }
		];

		for (const text of [lf, crlf, cr, mixed]) {
			expect(parseAll([text])).toStrictEqual(expected);
		}
	});

	it('given comment lines before, between and inside frames, when pushed, then they never produce a frame or change one', () => {
		const text = ': keep-alive\n\nevent: delta\n: inside\ndata: {"text":"a"}\n\n: keep-alive\n\n';

		expect(parseAll([text])).toStrictEqual([{ event: 'delta', data: '{"text":"a"}' }]);
	});

	it('given several data lines and fields with or without a space, when pushed, then data lines join with a line feed and id and retry fields are ignored', () => {
		const text = 'event:x\ndata:one\ndata: two\nid: 7\nretry: 100\n\n';

		expect(parseAll([text])).toStrictEqual([{ event: 'x', data: 'one\ntwo' }]);
	});

	it('given a frame with no data line, when pushed, then nothing is dispatched and the next frame is unaffected', () => {
		const text = 'event: ghost\n\nevent: real\ndata: 1\n\n';

		expect(parseAll([text])).toStrictEqual([{ event: 'real', data: '1' }]);
	});

	it('given a frame without an event line, when pushed, then it carries the default message name', () => {
		expect(parseAll(['data: 1\n\n'])).toStrictEqual([{ event: 'message', data: '1' }]);
	});

	it('given a frame whose blank line never arrives, when the input ends, then the frame is never returned', () => {
		const parser = createSseFrameParser();

		expect(parser.push('event: done\ndata: {"success":true}\n')).toStrictEqual([]);
		expect(parser.push('')).toStrictEqual([]);
	});

	it('given a multi-frame text, when it is split at every position, then the frames equal the unsplit parse', () => {
		const unsplit = parseAll([SAMPLE]);

		for (let cut = 0; cut <= SAMPLE.length; cut += 1) {
			expect(parseAll([SAMPLE.slice(0, cut), SAMPLE.slice(cut)])).toStrictEqual(unsplit);
		}
		expect(unsplit.map((entry) => entry.event)).toStrictEqual([
			'meta',
			'delta',
			'tool',
			'sources',
			'done'
		]);
	});

	it('given a CRLF multi-frame text, when it is split at every position including between CR and LF, then the frames equal the unsplit parse', () => {
		const crlf = SAMPLE.replaceAll('\n', '\r\n');
		const unsplit = parseAll([crlf]);

		for (let cut = 0; cut <= crlf.length; cut += 1) {
			expect(parseAll([crlf.slice(0, cut), crlf.slice(cut)]), `cut ${cut}`).toStrictEqual(unsplit);
		}
		expect(unsplit).toHaveLength(5);
	});

	it('given seeded random chunking of CRLF text, when pushed, then the frames equal the unsplit parse', () => {
		const text = SAMPLE.replaceAll('\n', '\r\n');
		const unsplit = parseAll([text]);

		for (let seed = 1; seed <= 40; seed += 1) {
			const random = seeded(seed);
			const chunks: string[] = [];
			let at = 0;
			while (at < text.length) {
				const size = 1 + Math.floor(random() * 9);
				chunks.push(text.slice(at, at + size));
				at += size;
			}
			expect(parseAll(chunks)).toStrictEqual(unsplit);
		}
	});

	it('given a frame that never terminates, when more than the buffer cap is pending, then a protocol error is thrown, while many small frames never reach the cap', () => {
		const capped = createSseFrameParser({ maxBufferChars: 64 });
		expect(() => capped.push('data: ' + 'x'.repeat(200))).toThrow(StreamProtocolError);

		const steady = createSseFrameParser({ maxBufferChars: 64 });
		let total = 0;
		for (let index = 0; index < 200; index += 1) total += steady.push('data: 1\n\n').length;
		expect(total).toBe(200);
	});
});

describe('parser and payload bounds', () => {
	it('given many short data lines with no blank line, when their total passes the cap, then a protocol error is thrown', () => {
		const parser = createSseFrameParser({ maxBufferChars: 64 });

		expect(() => {
			for (let index = 0; index < 10; index += 1) parser.push('data: 0123456789\n');
		}).toThrow(StreamProtocolError);
	});

	it('given signed turns with a negative, fractional or text sequence number or an unknown denial reason, when a done and an error event are parsed, then those entries and that reason are dropped', () => {
		const bad = { role: 'user', content: 'q', prev: '', sig: 's' };
		const done = parseWireEvent({
			event: 'done',
			data: JSON.stringify(
				doneData({
					turns: [
						{ ...bad, seq: -1 },
						{ ...bad, seq: 1.5 },
						{ ...bad, seq: '1' }
					]
				})
			)
		});
		const failure = parseWireEvent({
			event: 'error',
			data: JSON.stringify(errorData({ reason: 'bogus' }))
		});

		expect(done).toMatchObject({ type: 'done', turns: [] });
		expect(failure?.type).toBe('error');
		expect(failure && 'reason' in failure).toBe(false);
	});
});

describe('parseWireEvent', () => {
	it('given every event name with a valid payload, when parsed, then each becomes its typed event', () => {
		const source = { marker: 1, id: 'a', title: 'A', url: '/a', score: 0.5 };
		const turn = { role: 'user' as const, content: 'q', seq: 0, prev: '', sig: 's' };

		const meta: WireMeta = { type: 'meta', sessionToken: 't', remaining: 2 };
		const delta: WireDelta = { type: 'delta', text: 'hi' };
		const tool: WireTool = { type: 'tool', name: 'n', ok: false, code: 'TIMEOUT' };
		const sources: WireSources = { type: 'sources', sources: [source] };
		const done: WireDone = {
			type: 'done',
			message: 'Final answer',
			sources: [source],
			remaining: 1,
			sessionToken: 't',
			turns: [turn]
		};
		const failure: WireError = {
			type: 'error',
			code: 'CHAT_UNAVAILABLE',
			error: 'Support chat is not available at the moment.',
			status: 503,
			reason: 'cooldown',
			limiter: 'ip',
			remaining: 0,
			retryAfterMs: 5000,
			flagged: true,
			sessionToken: 't'
		};

		expect(
			parseWireEvent({ event: 'meta', data: '{"sessionToken":"t","remaining":2}' })
		).toStrictEqual(meta);
		expect(parseWireEvent({ event: 'meta', data: '{}' })).toStrictEqual({ type: 'meta' });
		expect(parseWireEvent({ event: 'delta', data: '{"text":"hi"}' })).toStrictEqual(delta);
		expect(
			parseWireEvent({ event: 'tool', data: '{"name":"n","ok":false,"code":"TIMEOUT"}' })
		).toStrictEqual(tool);
		expect(
			parseWireEvent({ event: 'sources', data: JSON.stringify({ sources: [source] }) })
		).toStrictEqual(sources);
		expect(
			parseWireEvent({
				event: 'done',
				data: JSON.stringify(
					doneData({ sources: [source], remaining: 1, sessionToken: 't', turns: [turn] })
				)
			})
		).toStrictEqual(done);
		expect(
			parseWireEvent({
				event: 'error',
				data: JSON.stringify(
					errorData({
						reason: 'cooldown',
						limiter: 'ip',
						remaining: 0,
						retryAfterMs: 5000,
						flagged: true,
						sessionToken: 't'
					})
				)
			})
		).toStrictEqual(failure);
	});

	it('given an unknown or default event name, when parsed, then it is skipped without an error', () => {
		expect(parseWireEvent({ event: 'future', data: 'not even json' })).toBeUndefined();
		expect(parseWireEvent({ event: 'message', data: '{"text":"a"}' })).toBeUndefined();
	});

	it('given invalid JSON or a payload of the wrong shape, when a known event is parsed, then a protocol error is thrown', () => {
		const bad: Array<[string, string]> = [
			['delta', '{not json'],
			['delta', '{"text":1}'],
			['delta', '[]'],
			['meta', '{"remaining":"4"}'],
			['meta', '{"sessionToken":5}'],
			['tool', '{"name":"n","ok":"yes"}'],
			['tool', '{"ok":true}'],
			['sources', '{"sources":"x"}'],
			['done', '{"success":true}'],
			['done', '{"success":false,"message":"x"}'],
			['done', '{"success":true,"message":"x","remaining":"1"}'],
			['error', '{"success":false}'],
			['error', '{"success":true,"code":"X"}']
		];

		for (const [event, data] of bad) {
			expect(() => parseWireEvent({ event, data }), `${event} ${data}`).toThrow(
				StreamProtocolError
			);
		}
	});

	it('given sources and turns with invalid entries, when a done event is parsed, then only well-formed entries are kept and unknown fields are dropped', () => {
		const good = { marker: 1, id: 'a', title: 'A' };
		const turn = { role: 'assistant', content: 'a', seq: 1, prev: 'p', sig: 's' };
		const event = parseWireEvent({
			event: 'done',
			data: JSON.stringify(
				doneData({
					sources: [good, { marker: '2', id: 'b', title: 'B' }, null, 5],
					turns: [
						turn,
						{ role: 'system', content: 'x', seq: 0, prev: '', sig: 's' },
						{ role: 'user' }
					],
					documents: [{ secret: true }],
					userMessage: 'leak'
				})
			)
		});

		expect(event).toStrictEqual({
			type: 'done',
			message: 'Final answer',
			sources: [good],
			turns: [turn]
		});
	});
});

describe('readDonePayload and readErrorPayload', () => {
	it('given the JSON success body, when it is read, then it becomes a done event and anything else gives nothing', () => {
		expect(readDonePayload({ success: true, message: 'm', remaining: 2 })).toStrictEqual({
			type: 'done',
			message: 'm',
			remaining: 2
		});
		expect(readDonePayload({ success: true })).toBeUndefined();
		expect(readDonePayload({ success: false, message: 'm' })).toBeUndefined();
		expect(readDonePayload({ success: true, message: 'm', remaining: '2' })).toBeUndefined();
		expect(readDonePayload('text')).toBeUndefined();
		expect(readDonePayload(null)).toBeUndefined();
		expect(readDonePayload([])).toBeUndefined();
	});

	it('given a failure body, when it is read, then a code is optional unless required and a success body is never an error', () => {
		expect(readErrorPayload({ success: false, error: 'No' })).toStrictEqual({
			type: 'error',
			error: 'No'
		});
		expect(
			readErrorPayload({ success: false, error: 'No' }, { requireCode: true })
		).toBeUndefined();
		expect(
			readErrorPayload(
				{ success: false, code: 'RATE_LIMITED', remaining: 0 },
				{ requireCode: true }
			)
		).toStrictEqual({ type: 'error', code: 'RATE_LIMITED', remaining: 0 });
		expect(readErrorPayload({ success: true, code: 'X' })).toBeUndefined();
		expect(readErrorPayload(undefined)).toBeUndefined();
	});
});

describe('readWireEvents', () => {
	it('given a stream sliced into one-byte chunks, when it is read, then multi-byte text survives and heartbeats are ignored', async () => {
		const chunks = splitBytes(bytes(SAMPLE), [1]);

		const events = await collect(bodyOfChunks(chunks));

		expect(events.map((event) => event.type)).toStrictEqual([
			'meta',
			'delta',
			'tool',
			'sources',
			'done'
		]);
		expect(events[1]).toStrictEqual({ type: 'delta', text: 'Héllo 😀 世界' });
	});

	it('given seeded random byte chunking, when the stream is read, then the events equal the unsliced read', async () => {
		const expected = await collect(bodyOfChunks([SAMPLE]));

		for (let seed = 1; seed <= 25; seed += 1) {
			const random = seeded(seed);
			const sizes = Array.from({ length: 12 }, () => 1 + Math.floor(random() * 7));
			expect(await collect(bodyOfChunks(splitBytes(bytes(SAMPLE), sizes)))).toStrictEqual(expected);
		}
	});

	it('given a four-byte character split across chunks, when it is read, then it arrives whole with no replacement character', async () => {
		const data = bytes(frame('delta', { text: '😀' }));
		const at = data.indexOf(0xf0) + 2;

		const events = await collect(bodyOfChunks([data.slice(0, at), data.slice(at)]));

		expect(events).toStrictEqual([{ type: 'delta', text: '😀' }]);
	});

	it('given a stream that ends inside a frame, when it is read, then the unfinished frame is not yielded and the read completes', async () => {
		const events = await collect(
			bodyOfChunks([
				frame('delta', { text: 'a' }),
				'event: done\ndata: {"success":true,"message":"m"}\n'
			])
		);

		expect(events).toStrictEqual([{ type: 'delta', text: 'a' }]);
	});

	it('given an unknown event between known ones, when it is read, then it is skipped', async () => {
		const events = await collect(
			bodyOfChunks([
				frame('delta', { text: 'a' }),
				frame('future', { x: 1 }),
				frame('delta', { text: 'b' })
			])
		);

		expect(events).toStrictEqual([
			{ type: 'delta', text: 'a' },
			{ type: 'delta', text: 'b' }
		]);
	});

	it('given a frame with invalid JSON, when it is read, then a protocol error is thrown and the stream is cancelled', async () => {
		const source = controlledBody();
		source.push('event: delta\ndata: {broken\n\n');

		await expect(collect(source.body)).rejects.toBeInstanceOf(StreamProtocolError);
		expect(source.cancelled).toHaveBeenCalledTimes(1);
	});

	it('given a consumer that stops early, when the generator is closed, then the stream is cancelled once', async () => {
		const source = controlledBody();
		source.push(frame('delta', { text: 'a' }));
		const iterator = readWireEvents(source.body);

		const first = await iterator.next();
		await iterator.return(undefined);
		await tick();

		expect(first.value).toStrictEqual({ type: 'delta', text: 'a' });
		expect(source.cancelled).toHaveBeenCalledTimes(1);
	});

	it('given a pending read, when the signal aborts, then the read ends at once and the stream is cancelled', async () => {
		const source = controlledBody();
		const controller = new AbortController();
		const pending = collect(source.body, controller.signal);
		await tick();

		controller.abort();

		await expect(pending).resolves.toStrictEqual([]);
		expect(source.cancelled).toHaveBeenCalledTimes(1);
	});

	it('given a signal that is already aborted, when a read starts, then nothing is read and the stream is cancelled', async () => {
		const source = controlledBody();
		source.push(frame('delta', { text: 'a' }));
		const controller = new AbortController();
		controller.abort();

		await expect(collect(source.body, controller.signal)).resolves.toStrictEqual([]);
		expect(source.cancelled).toHaveBeenCalledTimes(1);
	});

	it('given a body that fails mid-stream, when it is read, then the failure surfaces as is after the events before it', async () => {
		const source = controlledBody();
		source.push(frame('delta', { text: 'a' }));
		const events: StreamWireEvent[] = [];
		const failure = new Error('connection reset');

		const reading = (async (): Promise<void> => {
			for await (const event of readWireEvents(source.body)) events.push(event);
		})();
		await tick();
		source.fail(failure);

		await expect(reading).rejects.toBe(failure);
		expect(events).toStrictEqual([{ type: 'delta', text: 'a' }]);
	});
});
