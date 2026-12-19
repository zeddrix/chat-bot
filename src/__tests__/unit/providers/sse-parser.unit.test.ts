import { describe, expect, it, vi } from 'vitest';
import {
	SseLimitError,
	createSseParser,
	parseSse,
	type SseLimitCode,
	type SseMessage,
	type SseParser,
	type SseParserOptions
} from '../../../lib/providers/sse.js';

vi.setConfig({ testTimeout: 60_000 });

const encoder = new TextEncoder();

function bytes(text: string): Uint8Array {
	return encoder.encode(text);
}

function run(chunks: Uint8Array[], options: SseParserOptions = {}): SseMessage[] {
	const parser: SseParser = createSseParser(options);
	const messages: SseMessage[] = [];
	for (const chunk of chunks) messages.push(...parser.push(chunk));
	messages.push(...parser.end());
	return messages;
}

function whole(text: string, options: SseParserOptions = {}): SseMessage[] {
	return run([bytes(text)], options);
}

function limitCode(action: () => unknown): SseLimitCode {
	try {
		action();
	} catch (error) {
		expect(error).toBeInstanceOf(SseLimitError);
		return (error as SseLimitError).code;
	}
	throw new Error('expected an SseLimitError');
}

function seeded(seed: number): () => number {
	let state = seed;
	return () => {
		state = (state * 1664525 + 1013904223) % 4294967296;
		return state / 4294967296;
	};
}

describe('createSseParser lines and fields', () => {
	it('given LF, CRLF and CR line endings, when the same stream is parsed, then every form yields the same messages', () => {
		const expected: SseMessage[] = [{ data: 'one' }, { data: 'two' }, { data: '[DONE]' }];
		for (const eol of ['\n', '\r\n', '\r']) {
			const text = ['data: one', '', 'data: two', '', 'data: [DONE]', '', ''].join(eol);
			expect(whole(text)).toEqual(expected);
		}
	});

	it('given mixed line endings in one stream, when parsed, then each terminator ends exactly one line', () => {
		expect(whole('data: a\r\n\ndata: b\r\rdata: c\n\r\n')).toEqual([
			{ data: 'a' },
			{ data: 'b' },
			{ data: 'c' }
		]);
	});

	it('given CRLF lines inside one chunk, when parsed, then each CRLF is one terminator and multi line data stays one event', () => {
		expect(whole('data: x\r\ndata: y\r\n\r\ndata: z\r\n\r\n')).toEqual([
			{ data: 'x\ny' },
			{ data: 'z' }
		]);
	});

	it('given a chunk ending in CR then an empty chunk then a chunk starting with LF, when parsed, then the CRLF is still one terminator', () => {
		expect(run([bytes('data: a\r'), new Uint8Array(0), bytes('\ndata: b\r\n\r\n')])).toEqual([
			{ data: 'a\nb' }
		]);
		expect(run([bytes('data: a\r'), new Uint8Array(0), new Uint8Array(0), bytes('\n\n')])).toEqual([
			{ data: 'a' }
		]);
	});

	it('given a CRLF split between two chunks, when parsed, then it is one terminator and the event is not cut early', () => {
		expect(run([bytes('data: a\r'), bytes('\ndata: b\r\n\r\n')])).toEqual([{ data: 'a\nb' }]);
		expect(run([bytes('data: a\r'), bytes('\r\n')])).toEqual([{ data: 'a' }]);
	});

	it('given comment lines and keepalives, when parsed, then they produce no message and do not break an event', () => {
		expect(whole(': keepalive\n\ndata: x\n: mid event comment\ndata: y\n\n:\n\n')).toEqual([
			{ data: 'x\ny' }
		]);
	});

	it('given data with and without a space after the colon, when parsed, then exactly one leading space is removed', () => {
		expect(whole('data:a\n\ndata: a\n\ndata:  a\n\ndata:\ta\n\n')).toEqual([
			{ data: 'a' },
			{ data: 'a' },
			{ data: ' a' },
			{ data: '\ta' }
		]);
	});

	it('given several data lines in one event, when parsed, then they are joined with a newline', () => {
		expect(whole('data: first\ndata: second\ndata:\ndata: fourth\n\n')).toEqual([
			{ data: 'first\nsecond\n\nfourth' }
		]);
	});

	it('given a data line with an empty value or no colon at all, when parsed, then the message data is an empty string', () => {
		expect(whole('data:\n\ndata\n\n')).toEqual([{ data: '' }, { data: '' }]);
	});

	it('given event and id fields, when parsed, then the event name is surfaced for that event only and the id persists', () => {
		expect(whole('event: ping\nid: 7\ndata: a\n\ndata: b\n\nevent: x\n\ndata: c\n\n')).toEqual([
			{ data: 'a', event: 'ping', id: '7' },
			{ data: 'b', id: '7' },
			{ data: 'c', id: '7' }
		]);
	});

	it('given an id with a NUL, a retry field and unknown fields, when parsed, then they are ignored', () => {
		expect(
			whole('id: a\0b\nretry: 5\nfoo: bar\n__proto__: x\nconstructor: y\ndata: ok\n\n')
		).toEqual([{ data: 'ok' }]);
	});

	it('given blank lines with no data, when parsed, then no message is dispatched', () => {
		expect(whole('\n\n\r\n\r\r')).toEqual([]);
		expect(whole('event: lonely\n\n')).toEqual([]);
	});

	it('given [DONE] and JSON payloads, when parsed, then the data is passed through untouched', () => {
		expect(whole('data: {"a":1}\n\ndata: [DONE]\n\n')).toEqual([
			{ data: '{"a":1}' },
			{ data: '[DONE]' }
		]);
	});

	it('given a final event without its blank line, when the stream ends, then the pending event is still delivered once', () => {
		expect(whole('data: a\n\ndata: tail')).toEqual([{ data: 'a' }, { data: 'tail' }]);
		expect(whole('data: a\n\ndata: tail\n')).toEqual([{ data: 'a' }, { data: 'tail' }]);
	});

	it('given a byte order mark at the start, when parsed, then it is not part of the first field', () => {
		expect(run([new Uint8Array([0xef, 0xbb, 0xbf]), bytes('data: a\n\n')])).toEqual([
			{ data: 'a' }
		]);
	});

	it('given invalid UTF-8 bytes, when parsed, then they become replacement characters and nothing throws', () => {
		const messages = run([new Uint8Array([...bytes('data: a'), 0xff, 0xfe, ...bytes('b\n\n')])]);
		expect(messages).toEqual([{ data: 'a\uFFFD\uFFFDb' }]);
	});

	it('given a data line that contains an escaped newline and a fake data prefix inside JSON, when parsed, then it stays one message', () => {
		const payload = JSON.stringify({ text: 'hi\ndata: {"fake":true}\n\ndata: [DONE]' });
		expect(whole(`data: ${payload}\n\n`)).toEqual([{ data: payload }]);
	});

	it('given the same bytes twice, when parsed by two parsers, then the results are equal', () => {
		const text = 'data: a\r\ndata: b\r\n\r\n: c\r\ndata: d\r\n\r\n';
		expect(whole(text)).toEqual(whole(text));
	});

	it('given a chunk that is not bytes, when pushed, then it throws a TypeError', () => {
		const parser = createSseParser();
		expect(() => parser.push('data: a\n\n' as unknown as Uint8Array)).toThrow(TypeError);
	});

	it('given bad limits, when the parser is created, then it throws and good limits are accepted', () => {
		for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
			expect(() => createSseParser({ maxLineChars: bad })).toThrow(TypeError);
			expect(() => createSseParser({ maxStreamBytes: bad })).toThrow(TypeError);
		}
		expect(() => createSseParser({ maxLineChars: 1, maxStreamBytes: 1 })).not.toThrow();
	});
});

describe('createSseParser chunk boundaries', () => {
	const STREAM =
		'data: {"a":"caf\u00e9 \u20ac \ud83d\ude00 end"}\r\n\r\n' +
		': comment \ud83d\ude00\n' +
		'event: x\r' +
		'data: two\ndata: lines\r\n' +
		'\r' +
		'data: [DONE]\n\n';

	const EXPECTED: SseMessage[] = [
		{ data: '{"a":"caf\u00e9 \u20ac \ud83d\ude00 end"}' },
		{ data: 'two\nlines', event: 'x' },
		{ data: '[DONE]' }
	];

	it('given the stream is whole, when parsed, then it matches the golden messages', () => {
		expect(whole(STREAM)).toEqual(EXPECTED);
	});

	it('given the stream is split at every single byte boundary, when parsed, then every split gives the same messages', () => {
		const all = bytes(STREAM);
		for (let cut = 0; cut <= all.length; cut += 1) {
			expect(run([all.slice(0, cut), all.slice(cut)])).toEqual(EXPECTED);
		}
	});

	it('given the stream arrives one byte at a time, when parsed, then the messages are the same', () => {
		const all = bytes(STREAM);
		const chunks = Array.from(all, (value) => new Uint8Array([value]));
		expect(run(chunks)).toEqual(EXPECTED);
	});

	it('given a four byte emoji and a three byte character split inside their bytes, when parsed, then they decode whole', () => {
		const all = bytes('data: \ud83d\ude00\u20ac\n\n');
		for (let first = 1; first < all.length; first += 1) {
			for (let second = first; second < all.length; second += 1) {
				expect(run([all.slice(0, first), all.slice(first, second), all.slice(second)])).toEqual([
					{ data: '\ud83d\ude00\u20ac' }
				]);
			}
		}
	});

	it('given seeded random splits into many chunks, when parsed, then the messages never change', () => {
		const all = bytes(STREAM);
		const random = seeded(20261219);
		for (let round = 0; round < 300; round += 1) {
			const chunks: Uint8Array[] = [];
			let at = 0;
			while (at < all.length) {
				const size = 1 + Math.floor(random() * 9);
				chunks.push(all.slice(at, at + size));
				at += size;
			}
			expect(run(chunks)).toEqual(EXPECTED);
		}
	});

	it('given empty chunks between real ones, when parsed, then they change nothing', () => {
		const all = bytes(STREAM);
		const chunks = [new Uint8Array(0), all.slice(0, 10), new Uint8Array(0), all.slice(10)];
		expect(run(chunks)).toEqual(EXPECTED);
	});
});

describe('createSseParser limits and hostile streams', () => {
	it('given a line of exactly the cap and one character more, when parsed, then the boundary is inclusive', () => {
		const ok = `data: ${'a'.repeat(94)}\n\n`;
		expect(whole(ok, { maxLineChars: 100 })).toHaveLength(1);
		const over = `data: ${'a'.repeat(95)}\n\n`;
		expect(limitCode(() => whole(over, { maxLineChars: 100 }))).toBe('LINE_TOO_LONG');
	});

	it('given a long line still waiting for its terminator across chunks, when it passes the cap, then it is rejected before the terminator arrives', () => {
		const parser = createSseParser({ maxLineChars: 50 });
		parser.push(bytes('data: ' + 'a'.repeat(40)));
		expect(limitCode(() => parser.push(bytes('b'.repeat(5))))).toBe('LINE_TOO_LONG');
	});

	it('given one huge line in a single chunk, when parsed, then it is rejected as too long', () => {
		for (const size of [70_000, 200_000, 5_000_000]) {
			expect(limitCode(() => whole('data: ' + 'x'.repeat(size) + '\n\n'))).toBe('LINE_TOO_LONG');
		}
	});

	it('given a huge line made of one byte chunks, when parsed, then it is rejected at the first character past the cap', () => {
		const parser = createSseParser({ maxLineChars: 1000 });
		let pushed = 0;
		const code = limitCode(() => {
			for (;;) {
				pushed += 1;
				parser.push(new Uint8Array([0x61]));
			}
		});
		expect(code).toBe('LINE_TOO_LONG');
		expect(pushed).toBe(1001);
	});

	it('given a total of exactly the byte cap and one byte more, when parsed, then the boundary is inclusive', () => {
		const text = 'data: ab\n\n';
		const size = bytes(text).length;
		expect(whole(text, { maxStreamBytes: size })).toHaveLength(1);
		expect(limitCode(() => whole(text, { maxStreamBytes: size - 1 }))).toBe('STREAM_TOO_LARGE');
	});

	it('given hundreds of thousands of one byte chunks, when the byte cap is reached, then the parser stops at exactly the cap', () => {
		const cap = 262_144;
		const parser = createSseParser({ maxStreamBytes: cap });
		let pushed = 0;
		const byte = new Uint8Array([0x0a]);
		const code = limitCode(() => {
			for (;;) {
				pushed += 1;
				parser.push(byte);
			}
		});
		expect(code).toBe('STREAM_TOO_LARGE');
		expect(pushed).toBe(cap + 1);
	});

	it('given a million tiny events within the caps, when parsed, then every one is delivered in order', () => {
		const chunk = bytes('data: 1\n\n'.repeat(1000));
		const parser = createSseParser({ maxStreamBytes: 20_000_000 });
		let count = 0;
		for (let round = 0; round < 1000; round += 1) count += parser.push(chunk).length;
		expect(count).toBe(1_000_000);
	});

	it('given a never ending source, when parsed through parseSse, then it stops with a limit error and closes the source', async () => {
		let closed = false;
		let produced = 0;
		async function* endless(): AsyncGenerator<Uint8Array> {
			try {
				for (;;) {
					produced += 1;
					yield bytes('data: x\n\n');
				}
			} finally {
				closed = true;
			}
		}
		const seen: SseMessage[] = [];
		await expect(
			(async () => {
				for await (const message of parseSse(endless(), { maxStreamBytes: 9 * 100 })) {
					seen.push(message);
				}
			})()
		).rejects.toBeInstanceOf(SseLimitError);
		expect(seen).toHaveLength(100);
		expect(produced).toBe(101);
		expect(closed).toBe(true);
	});

	it('given a data payload with prototype names as JSON keys, when parsed, then the text is carried verbatim and nothing is polluted', () => {
		const payload = '{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}}}';
		expect(whole(`data: ${payload}\n\n`)).toEqual([{ data: payload }]);
		expect(({} as Record<string, unknown>).polluted).toBeUndefined();
	});
});

describe('parseSse', () => {
	it('given a chunk source, when iterated, then it yields the messages in order and flushes the tail at the end', async () => {
		async function* source(): AsyncGenerator<Uint8Array> {
			yield bytes('data: a\n');
			yield bytes('\ndata: b\n\ndata: ta');
			yield bytes('il');
		}
		const seen: SseMessage[] = [];
		for await (const message of parseSse(source())) seen.push(message);
		expect(seen).toEqual([{ data: 'a' }, { data: 'b' }, { data: 'tail' }]);
	});

	it('given a consumer that stops early, when it leaves the loop, then the source is closed', async () => {
		let closed = false;
		async function* source(): AsyncGenerator<Uint8Array> {
			try {
				yield bytes('data: a\n\n');
				yield bytes('data: b\n\n');
			} finally {
				closed = true;
			}
		}
		for await (const message of parseSse(source())) {
			expect(message.data).toBe('a');
			break;
		}
		expect(closed).toBe(true);
	});
});
