import { describe, expect, it } from 'vitest';
import {
	DEFAULT_SSE_HEARTBEAT_MS,
	SSE_HEARTBEAT_FRAME,
	SSE_RESPONSE_HEADERS,
	acceptsEventStream,
	encodeSseEvent
} from '../../../lib/sveltekit/sse.js';
import type { SseEventName } from '../../../lib/sveltekit/sse.js';
import { parseEventStream, seeded } from './sse-harness.js';

const NAMES: SseEventName[] = ['meta', 'delta', 'tool', 'sources', 'done', 'error'];

const SPECIAL = [
	'',
	'plain',
	'line one\nline two',
	'carriage\rreturn',
	'windows\r\nnewline',
	'\n\n\n',
	'separator\u2028and\u2029paragraph',
	'lone high \ud800 surrogate',
	'lone low \udc00 surrogate',
	'pair \ud83d\ude00 intact',
	'event: forged\ndata: injected',
	'data: x\n\ndata: y',
	': a comment\n',
	'nul \u0000 byte',
	'bom \uFEFF inside',
	'backslash \\ and "quotes"',
	'tab\tand\u000bvertical\u000cform',
	'next line \u0085 and \u00a0 nbsp'
];

function frameOf(name: SseEventName, data: unknown): string {
	return encodeSseEvent(name, data);
}

describe('SSE wire format', () => {
	it('given an event name and a payload, when it is encoded, then it is one event line, one JSON data line and a blank line', () => {
		expect(frameOf('delta', { text: 'hi' })).toBe('event: delta\ndata: {"text":"hi"}\n\n');
		expect(frameOf('meta', {})).toBe('event: meta\ndata: {}\n\n');
	});

	it('given every event name, when a frame is encoded, then it starts with that name and parses back as that event', () => {
		for (const name of NAMES) {
			const parsed = parseEventStream(frameOf(name, { n: name }));
			expect(parsed.incomplete).toBe(false);
			expect(parsed.events).toEqual([
				{ kind: 'event', event: name, data: JSON.stringify({ n: name }) }
			]);
		}
	});

	it('given hostile strings in a payload, when a frame is encoded, then the frame has exactly three line breaks and no CR, U+2028 or U+2029', () => {
		for (const text of SPECIAL) {
			const frame = frameOf('delta', { text, nested: { list: [text] } });
			expect(frame.split('\n'), JSON.stringify(text)).toHaveLength(4);
			expect(frame.endsWith('\n\n')).toBe(true);
			expect(frame).not.toMatch(/[\r\u2028\u2029]/);
			const parsed = parseEventStream(frame);
			expect(parsed.events).toHaveLength(1);
			expect(JSON.parse(parsed.events[0].data)).toEqual({ text, nested: { list: [text] } });
		}
	});

	it('given lone surrogates, when a frame is encoded and its UTF-8 bytes are decoded, then the text survives and no replacement character appears', () => {
		const text = 'a\ud800b\udc00c\ud83d';
		const frame = frameOf('delta', { text });
		const decoded = new TextDecoder().decode(new TextEncoder().encode(frame));

		expect(decoded).toBe(frame);
		expect(frame).not.toContain('\ufffd');
		expect(JSON.parse(parseEventStream(decoded).events[0].data)).toEqual({ text });
	});

	it('given payload text that looks like SSE fields, when a frame is encoded, then a spec parser sees one event and no injected field', () => {
		const text = 'x\r\nevent: error\r\ndata: {"forged":true}\r\n\r\n: comment\r\nid: 9';
		const parsed = parseEventStream(frameOf('delta', { text }));

		expect(parsed.items).toHaveLength(1);
		expect(parsed.events[0].event).toBe('delta');
		expect(JSON.parse(parsed.events[0].data)).toEqual({ text });
	});

	it('given a payload that JSON cannot represent, when it is encoded, then it throws a TypeError instead of writing a broken frame', () => {
		const circular: Record<string, unknown> = {};
		circular.self = circular;

		expect(() => frameOf('done', { big: 1n })).toThrow(TypeError);
		expect(() => frameOf('done', circular)).toThrow(TypeError);
		expect(() => frameOf('done', undefined)).toThrow('not JSON serializable');
		expect(() => frameOf('done', () => 1)).toThrow('not JSON serializable');
	});

	it('given seeded random payloads with control characters, when many frames are concatenated, then a spec parser returns every event in order with equal data', () => {
		const random = seeded(20261219);
		const alphabet = [
			'a',
			'Z',
			' ',
			':',
			'\n',
			'\r',
			'\t',
			'\u2028',
			'\u2029',
			'\ud800',
			'\udc00',
			'\ud83d\ude00',
			'\u00e9',
			'"',
			'\\',
			'\u0000',
			'event:',
			'data:'
		];
		const sent: Array<{ name: SseEventName; payload: unknown }> = [];
		let stream = '';
		for (let index = 0; index < 400; index += 1) {
			let text = '';
			const length = Math.floor(random() * 40);
			for (let piece = 0; piece < length; piece += 1) {
				text += alphabet[Math.floor(random() * alphabet.length)];
			}
			const name = NAMES[Math.floor(random() * NAMES.length)];
			const payload = { text, list: [text, index], flag: random() > 0.5 };
			sent.push({ name, payload });
			stream += frameOf(name, payload);
		}

		const parsed = parseEventStream(stream);

		expect(parsed.incomplete).toBe(false);
		expect(parsed.comments).toEqual([]);
		expect(parsed.events).toHaveLength(sent.length);
		parsed.events.forEach((event, index) => {
			expect(event.event).toBe(sent[index].name);
			expect(JSON.parse(event.data)).toEqual(sent[index].payload);
		});
	});

	it('given the heartbeat frame, when it sits between events, then a spec parser reads it as a comment and every event stays whole', () => {
		const stream =
			frameOf('meta', {}) +
			SSE_HEARTBEAT_FRAME +
			frameOf('delta', { text: 'a' }) +
			SSE_HEARTBEAT_FRAME;

		const parsed = parseEventStream(stream);

		expect(SSE_HEARTBEAT_FRAME).toBe(': keep-alive\n\n');
		expect(parsed.incomplete).toBe(false);
		expect(parsed.items.map((item) => item.kind)).toEqual(['event', 'comment', 'event', 'comment']);
		expect(parsed.events.map((event) => event.event)).toEqual(['meta', 'delta']);
	});

	it('given the response constants, when they are read, then the headers and the default heartbeat are the documented values', () => {
		expect(SSE_RESPONSE_HEADERS).toEqual({
			'content-type': 'text/event-stream; charset=utf-8',
			'cache-control': 'no-store, no-transform',
			'x-accel-buffering': 'no'
		});
		expect(Object.keys(SSE_RESPONSE_HEADERS)).not.toContain('connection');
		expect(DEFAULT_SSE_HEARTBEAT_MS).toBe(15000);
	});
});

describe('the spec parser oracle', () => {
	it('given CRLF, CR and LF line ends and a BOM, when parsed, then events and comments are read as the HTML standard says', () => {
		const text =
			'\uFEFFevent: a\r\ndata: one\r\ndata:two\r\n\r\n: note\r: second\revent: b\ndata\n\n:\n\n';

		const parsed = parseEventStream(text);

		expect(parsed.events).toEqual([
			{ kind: 'event', event: 'a', data: 'one\ntwo' },
			{ kind: 'event', event: 'b', data: '' }
		]);
		expect(parsed.comments.map((item) => item.text)).toEqual([' note', ' second', '']);
		expect(parsed.incomplete).toBe(false);
	});

	it('given a frame cut before its blank line, when parsed, then it reports the stream as incomplete and dispatches nothing', () => {
		expect(parseEventStream('event: delta\ndata: {}\n')).toMatchObject({
			events: [],
			incomplete: true
		});
		expect(parseEventStream('event: delta\ndata: {}')).toMatchObject({
			events: [],
			incomplete: true
		});
	});
});

describe('acceptsEventStream', () => {
	function requestWith(accept: string | undefined): Request {
		return new Request('http://localhost/api/chat', {
			method: 'POST',
			headers: accept === undefined ? {} : { accept }
		});
	}

	it.each([
		['text/event-stream', true],
		['TEXT/Event-Stream', true],
		['text/event-stream; charset=utf-8', true],
		['  text/event-stream  ', true],
		['application/json, text/event-stream', true],
		['application/json;q=0.9,text/event-stream;q=0.5', true],
		['text/event-stream;q=1', true],
		['text/event-stream;q=0.001', true],
		['text/event-stream;q=bogus', true],
		['text/event-stream;q=0', false],
		['text/event-stream;q=0.0', false],
		['text/event-stream; q=0.000', false],
		['*/*', false],
		['text/*', false],
		['application/json', false],
		['text/html,application/xhtml+xml', false],
		['text/event-streams', false],
		['xtext/event-stream', false],
		['text/event-stream/extra', false],
		['', false]
	])(
		'given the Accept header %j, when the request is inspected, then selection is %s',
		(accept, expected) => {
			expect(acceptsEventStream(requestWith(accept))).toBe(expected);
		}
	);

	it('given a request without an Accept header, when it is inspected, then it is not an event stream request', () => {
		expect(acceptsEventStream(requestWith(undefined))).toBe(false);
	});

	it('given objects that are not requests, when they are inspected, then none selects SSE and nothing throws', () => {
		const throwing = {
			headers: {
				get: (): string => {
					throw new Error('boom');
				}
			}
		};
		const wrongType = { headers: { get: (): number => 5 } };

		for (const value of [
			undefined,
			null,
			7,
			'text/event-stream',
			{},
			{ headers: null },
			throwing,
			wrongType
		]) {
			expect(acceptsEventStream(value)).toBe(false);
		}
	});

	it('given a plain object with a headers getter, when Accept names the stream, then it selects SSE', () => {
		const fake = {
			headers: {
				get: (name: string): string | null => (name === 'accept' ? 'text/event-stream' : null)
			}
		};

		expect(acceptsEventStream(fake)).toBe(true);
	});
});
