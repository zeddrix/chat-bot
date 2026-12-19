import { afterAll, describe, expect, it, vi } from 'vitest';
import type { ChatEvent, ChatPipelineFailure, GenerateInput } from '../../../lib/core/types.js';
import { createChatPipeline } from '../../../lib/core/pipeline.js';
import { DEFAULT_CHAT_ERROR_MESSAGES } from '../../../lib/sveltekit/handler.js';
import type { SvelteKitChatHandlerConfig } from '../../../lib/sveltekit/handler.js';
import { createMemoryAnswerCache } from '../../../lib/retrieval/answer-cache.js';
import { createFaqMatcher } from '../../../lib/retrieval/faq.js';
import { withAnswerCacheStream, withFaqShortCircuitStream } from '../../../lib/server.js';
import {
	controlledStream,
	doneEvent,
	eventsOf,
	probeStream,
	textDelta,
	textStream
} from '../core/stream-harness.js';
import {
	NOW,
	SSE_ACCEPT,
	build,
	eventFor,
	namesOf,
	payloadsOf,
	post,
	readSse,
	readerOf,
	respond,
	snapshotOf
} from './sse-handler-harness.js';
import { PARITY_GOLDEN, PARITY_SCENARIOS, stripVolatile } from './sse-parity-scenarios.js';
import { parseEventStream, seeded, settle, unhandledRejections, until } from './sse-harness.js';
import type { ParsedStream } from './sse-harness.js';

vi.setConfig({ testTimeout: 30_000 });

const guard = unhandledRejections();
afterAll(() => {
	guard.stop();
});

const UNAVAILABLE = DEFAULT_CHAT_ERROR_MESSAGES.CHAT_UNAVAILABLE;

describe('SSE selection and response head', () => {
	it('given Accept text/event-stream, when a message is posted, then it answers 200 with the SSE headers, a stream body and no hop-by-hop or length headers', async () => {
		const { handle } = build();

		const response = await respond(handle, post({ message: 'hi' }));

		expect(response.status).toBe(200);
		expect(response.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');
		expect(response.headers.get('cache-control')).toBe('no-store, no-transform');
		expect(response.headers.get('x-accel-buffering')).toBe('no');
		expect(response.headers.get('connection')).toBeNull();
		expect(response.headers.get('content-length')).toBeNull();
		expect(response.headers.get('retry-after')).toBeNull();
		expect(response.body).toBeInstanceOf(ReadableStream);
		await readSse(response);
	});

	it('given no generateStream, when a message streams, then the events are meta, one delta with the whole reply and done, and nothing else', async () => {
		const { handle } = build();

		const parsed: ParsedStream = await readSse(await respond(handle, post({ message: 'hi' })));

		expect(parsed.incomplete).toBe(false);
		expect(parsed.comments).toEqual([]);
		expect(payloadsOf(parsed)).toStrictEqual([
			{ event: 'meta', data: {} },
			{ event: 'delta', data: { text: 'echo hi' } },
			{ event: 'done', data: { success: true, message: 'echo hi' } }
		]);
	});

	it('given a limiter with remaining, when a message streams, then meta and done carry remaining as the JSON body does', async () => {
		const { handle } = build({
			limiters: [{ name: 'm', consume: () => ({ allowed: true, remaining: 3 }) }]
		});

		const json = await respond(handle, post({ message: 'hi' }, {}));
		const parsed = await readSse(await respond(handle, post({ message: 'hi' })));

		const payloads = payloadsOf(parsed);
		expect(payloads[0]).toStrictEqual({ event: 'meta', data: { remaining: 3 } });
		expect(payloads.at(-1)).toStrictEqual({
			event: 'done',
			data: (await json.json()) as Record<string, unknown>
		});
	});

	it('given resolveSources, when a message streams, then a sources event precedes done and done carries the same sources as the JSON body', async () => {
		const sources = [{ marker: 1, id: 'a', title: 'Billing', url: '/help/billing' }];
		const { handle } = build({ resolveSources: () => sources });

		const json = (await (await respond(handle, post({ message: 'hi' }, {}))).json()) as Record<
			string,
			unknown
		>;
		const parsed = await readSse(await respond(handle, post({ message: 'hi' })));

		const payloads = payloadsOf(parsed);
		expect(payloads.map((item) => item.event)).toEqual(['meta', 'delta', 'sources', 'done']);
		expect(payloads[2].data).toStrictEqual({ sources });
		expect(payloads[3].data).toStrictEqual(json);
		expect(json.sources).toStrictEqual(sources);
	});

	it('given a request object without headers, when it is handled, then it is the legacy JSON path', async () => {
		const { handle } = build();

		const response = (await handle(
			eventFor({ json: async () => ({ message: 'hi' }) })
		)) as Response;

		expect(response.status).toBe(200);
		expect(response.headers.get('content-type')).toBe('application/json');
		expect(await response.json()).toStrictEqual({ success: true, message: 'echo hi' });
	});
});

describe('non-SSE requests are byte identical', () => {
	it.each(PARITY_SCENARIOS)(
		'given the parity scenario $label, when the request has no event-stream Accept, then status, header list and body text equal the golden captured from the handler before SSE existed',
		async ({ label, config, body, aborted }) => {
			const golden = PARITY_GOLDEN[label];
			const plain = build(config);
			const configured = build({ ...config, sse: { heartbeatMs: 5 } });
			const accepts: Array<Record<string, string>> = [
				{},
				{ accept: 'application/json' },
				{ accept: '*/*' },
				{ accept: 'text/event-stream;q=0' }
			];
			for (const headers of accepts) {
				for (const { handle } of [plain, configured]) {
					const controller = new AbortController();
					if (aborted) controller.abort(new Error('reason-canary'));
					const actual = await snapshotOf(
						await respond(handle, post(body, headers, aborted ? controller.signal : undefined))
					);

					expect({
						status: actual.status,
						headers: actual.headers,
						text: stripVolatile(actual.text)
					}).toStrictEqual(golden);
				}
			}
		}
	);

	it('given the golden table, when it is read, then it covers success, every failure family, a retry hint and an abort', () => {
		const statuses = new Set(Object.values(PARITY_GOLDEN).map((golden) => golden.status));
		const retry = Object.values(PARITY_GOLDEN).filter((golden) =>
			golden.headers.some(([name]) => name === 'retry-after')
		);

		expect(Object.keys(PARITY_GOLDEN).sort()).toEqual(
			PARITY_SCENARIOS.map((item) => item.label).sort()
		);
		expect([...statuses].sort()).toEqual([200, 400, 403, 429, 451, 503]);
		expect(retry.length).toBeGreaterThanOrEqual(3);
	});
});

describe('first-event failures are the normal JSON response', () => {
	interface Failing {
		label: string;
		config: Partial<SvelteKitChatHandlerConfig>;
		body: unknown;
		status: number;
	}

	const failing: Failing[] = [
		{ label: 'invalid JSON body', config: {}, body: 'not json', status: 400 },
		{ label: 'empty message', config: {}, body: { message: ' ' }, status: 400 },
		{ label: 'too long', config: {}, body: { message: 'x'.repeat(2000) }, status: 400 },
		{
			label: 'timed access denial with detail',
			config: {
				checkAccess: () => ({
					allow: false,
					reason: 'cooldown',
					retryAfterMs: 1500,
					detail: 'visible'
				})
			},
			body: { message: 'hi' },
			status: 429
		},
		{
			label: 'limiter',
			config: {
				limiters: [
					{ name: 'day', consume: () => ({ allowed: false, remaining: 0, resetAt: NOW + 60_000 }) }
				]
			},
			body: { message: 'hi' },
			status: 429
		},
		{ label: 'flagged', config: {}, body: { message: 'jailbreak please' }, status: 400 },
		{
			label: 'generate throws',
			config: {
				generate: () => {
					throw new Error('provider key sk-123 leaked');
				}
			},
			body: { message: 'hi' },
			status: 503
		},
		{
			label: 'generateStream throws before its first event',
			config: {
				generate: () => {
					throw new Error('provider key sk-123 leaked');
				},
				generateStream: () => {
					throw new Error('provider key sk-123 leaked');
				}
			},
			body: { message: 'hi' },
			status: 503
		},
		{
			label: 'status override',
			config: {
				statusFor: (failure: ChatPipelineFailure) => (failure.code === 'FLAGGED' ? 418 : undefined)
			},
			body: { message: 'jailbreak please' },
			status: 418
		},
		{
			label: 'custom wording',
			config: { errorMessages: { MESSAGE_TOO_LONG: 'Too much text.' } },
			body: { message: 'x'.repeat(2000) },
			status: 400
		}
	];

	it.each(failing)(
		'given $label with an event-stream Accept, when it is posted, then the status, headers and body equal the non-SSE response',
		async ({ config, body, status }) => {
			const { handle } = build(config);

			const sse = await snapshotOf(await respond(handle, post(body, SSE_ACCEPT)));
			const json = await snapshotOf(await respond(handle, post(body, {})));

			expect(sse).toStrictEqual(json);
			expect(sse.status).toBe(status);
			expect(sse.headers.find(([name]) => name === 'content-type')?.[1]).toBe('application/json');
			expect(sse.text).not.toContain('sk-123');
		}
	);

	it('given getContext throws, when an SSE request is posted, then it is the same 503 JSON failure as the JSON request', async () => {
		const { handle } = build({
			getContext: () => {
				throw new Error('ctx-secret');
			}
		});

		const sse = await snapshotOf(await respond(handle, post({ message: 'hi' }, SSE_ACCEPT)));
		const json = await snapshotOf(await respond(handle, post({ message: 'hi' }, {})));

		expect(sse).toStrictEqual(json);
		expect(sse.status).toBe(503);
	});

	it('given an already aborted request signal, when an SSE request is posted, then it answers the 503 JSON failure and calls no hook', async () => {
		const controller = new AbortController();
		controller.abort(new Error('reason-canary'));
		const { handle, generate } = build();

		const response = await respond(handle, post({ message: 'hi' }, SSE_ACCEPT, controller.signal));
		const text = await response.text();

		expect(response.status).toBe(503);
		expect(response.headers.get('content-type')).toBe('application/json');
		expect(JSON.parse(text)).toMatchObject({ success: false, code: 'CHAT_UNAVAILABLE' });
		expect(text).not.toContain('canary');
		expect(generate).not.toHaveBeenCalled();
	});
});

describe('failure after the first event', () => {
	function failingStream(
		message: string
	): NonNullable<SvelteKitChatHandlerConfig['generateStream']> {
		return () =>
			(async function* broken(): AsyncGenerator<ReturnType<typeof textDelta>, void, undefined> {
				yield textDelta('partial ');
				throw Object.assign(new Error(message), { cause: { secret: message }, detail: message });
			})();
	}

	it('given a provider that fails after a delta, when it streams, then the last event is a content-free error with the public fields and no done follows', async () => {
		const { handle } = build({ generateStream: failingStream('cause-canary-1') });

		const response = await respond(handle, post({ message: 'hi' }));
		const parsed = await readSse(response);

		expect(response.status).toBe(200);
		expect(namesOf(parsed)).toEqual(['meta', 'delta', 'error']);
		expect(payloadsOf(parsed)[1].data).toStrictEqual({ text: 'partial ' });
		expect(payloadsOf(parsed)[2].data).toStrictEqual({
			success: false,
			code: 'CHAT_UNAVAILABLE',
			error: UNAVAILABLE,
			status: 503
		});
		expect(parsed.incomplete).toBe(false);
	});

	it('given a provider stream that ends before done, when it streams, then meta is followed by one content-free error event and no done', async () => {
		const { handle } = build({
			generateStream: () => eventsOf()
		});

		const parsed = await readSse(await respond(handle, post({ message: 'hi' })));

		expect(namesOf(parsed)).toEqual(['meta', 'error']);
		expect(payloadsOf(parsed)[1].data).toStrictEqual({
			success: false,
			code: 'CHAT_UNAVAILABLE',
			error: UNAVAILABLE,
			status: 503
		});
	});

	it('given a failing provider whose error carries a canary in its message, cause and detail, when it streams, then no byte of the stream contains the canary', async () => {
		const { handle } = build({ generateStream: failingStream('SECRET-CANARY-xyz') });

		const response = await respond(handle, post({ message: 'hi' }));
		const text = await response.text();

		expect(text).not.toContain('SECRET-CANARY-xyz');
		expect(text).not.toContain('cause');
		expect(text).not.toContain('detail');
		expect(text).not.toContain('stage');
		expect(text).toContain('event: error');
	});

	it('given custom wording and a status override, when a stream fails after its first event, then the error event uses both', async () => {
		const { handle } = build({
			generateStream: failingStream('x'),
			errorMessages: { CHAT_UNAVAILABLE: 'Try later.' },
			statusFor: (failure: ChatPipelineFailure) =>
				failure.code === 'CHAT_UNAVAILABLE' ? 599 : undefined
		});

		const parsed = await readSse(await respond(handle, post({ message: 'hi' })));

		expect(payloadsOf(parsed).at(-1)?.data).toStrictEqual({
			success: false,
			code: 'CHAT_UNAVAILABLE',
			error: 'Try later.',
			status: 599
		});
	});

	it('given a statusFor that throws, when a stream fails after its first event, then the error event is the default unavailable event and nothing leaks', async () => {
		const { handle } = build({
			generateStream: failingStream('x'),
			statusFor: () => {
				throw new Error('status-canary');
			}
		});

		const response = await respond(handle, post({ message: 'hi' }));
		const text = await response.text();
		const parsed = parseEventStream(text);

		expect(namesOf(parsed)).toEqual(['meta', 'delta', 'error']);
		expect(payloadsOf(parsed).at(-1)?.data).toStrictEqual({
			success: false,
			code: 'CHAT_UNAVAILABLE',
			error: UNAVAILABLE,
			status: 503
		});
		expect(text).not.toContain('status-canary');
	});

	it('given a budget that rejects at the end, when it streams, then the failure after deltas is one error event and the session is not signed', async () => {
		const consume = vi.fn(async () => {
			throw new Error('budget-canary');
		});
		const { handle } = build({
			session: { secret: 'secret-0123456789' },
			generateStream: () => textStream(['a', 'b']),
			budget: { isExhausted: () => false, consume }
		});

		const response = await respond(handle, post({ message: 'hi' }));
		const text = await response.text();
		const parsed = parseEventStream(text);

		expect(namesOf(parsed)).toEqual(['meta', 'delta', 'delta', 'error']);
		expect(text).not.toContain('budget-canary');
		expect(text).not.toContain('"turns"');
	});
});

describe('live provider stream', () => {
	it('given a generateStream, when the provider streams in pieces, then deltas arrive as they are produced and done carries the joined reply', async () => {
		const source = controlledStream();
		const probe = probeStream(() => source);
		const { handle } = build({ generateStream: probe.generateStream });
		const pending = respond(handle, post({ message: 'hi' }));
		await until(() => probe.inputs.length === 1);
		source.push(textDelta('Hel'));

		const response = await pending;
		const reader = readerOf(response);
		const meta = await reader.read();
		const first = await reader.read();
		source.push(textDelta('lo'));
		const second = await reader.read();
		source.push({ type: 'usage', inputTokens: 3, outputTokens: 2 });
		source.push(doneEvent());
		const rest = await reader.readAll();

		expect(meta).toBe('event: meta\ndata: {}\n\n');
		expect(first).toBe('event: delta\ndata: {"text":"Hel"}\n\n');
		expect(second).toBe('event: delta\ndata: {"text":"lo"}\n\n');
		expect(rest).toBe('event: done\ndata: {"success":true,"message":"Hello"}\n\n');
		expect(source.returned).toBeGreaterThanOrEqual(1);
	});

	it('given tool events from the provider side, when it streams, then tool events carry only name, ok and code and arrive before the answer', async () => {
		const probe = probeStream((input: GenerateInput) =>
			(async function* withTool(): AsyncGenerator<ReturnType<typeof textDelta>, void, undefined> {
				input.onToolEvent?.({ kind: 'tool', tool: 'lookup_song', ok: true });
				input.onToolEvent?.({ kind: 'tool', tool: 'lookup_song', ok: false, code: 'NOT_FOUND' });
				yield textDelta('Found it.');
				yield doneEvent(2);
			})()
		);
		const { handle } = build({ generateStream: probe.generateStream });

		const parsed = await readSse(await respond(handle, post({ message: 'find a song' })));

		expect(payloadsOf(parsed)).toStrictEqual([
			{ event: 'meta', data: {} },
			{ event: 'tool', data: { name: 'lookup_song', ok: true } },
			{ event: 'tool', data: { name: 'lookup_song', ok: false, code: 'NOT_FOUND' } },
			{ event: 'delta', data: { text: 'Found it.' } },
			{ event: 'done', data: { success: true, message: 'Found it.' } }
		]);
	});

	it('given a filterOutput and a hold-back, when it streams, then only the safe prefix is sent as deltas and done holds the final filtered reply', async () => {
		const probe = probeStream(() =>
			textStream(['Visit ', 'the help page. ', 'SECRET-1234 should vanish.'])
		);
		const { handle } = build({
			generateStream: probe.generateStream,
			streamHoldBack: () => 12,
			filterOutput: ({ text }: { text: string }) => text.replaceAll('SECRET-1234 ', '')
		});

		const response = await respond(handle, post({ message: 'help' }));
		const text = await response.text();
		const parsed = parseEventStream(text);

		const joined = payloadsOf(parsed)
			.filter((item) => item.event === 'delta')
			.map((item) => item.data.text as string)
			.join('');
		expect(text).not.toContain('SECRET-1234');
		expect(joined).toBe('Visit the help page. should vanish.');
		expect(payloadsOf(parsed).at(-1)?.data).toStrictEqual({
			success: true,
			message: 'Visit the help page. should vanish.'
		});
	});
});

describe('signed history on the wire', () => {
	it('given a session secret, when an SSE turn finishes, then meta, done and the signed turns match the JSON body shape and verify on the next request', async () => {
		const seen: GenerateInput[] = [];
		const { handle } = build({
			session: { secret: 'wire-secret-0123456789' },
			generate: async (input: GenerateInput) => {
				seen.push(input);
				return { text: `reply ${seen.length}` };
			}
		});

		const json = (await (await respond(handle, post({ message: 'one' }, {}))).json()) as Record<
			string,
			unknown
		>;
		const parsed = await readSse(await respond(handle, post({ message: 'one' })));
		const payloads = payloadsOf(parsed);
		const done = payloads.at(-1)?.data ?? {};

		expect(Object.keys(done)).toEqual(Object.keys(json));
		expect(payloads[0].data).toStrictEqual({ sessionToken: done.sessionToken });
		expect(typeof done.sessionToken).toBe('string');
		const turns = done.turns as Array<Record<string, unknown>>;
		const jsonTurns = json.turns as Array<Record<string, unknown>>;
		expect(turns.map((turn) => Object.keys(turn))).toEqual(
			jsonTurns.map((turn) => Object.keys(turn))
		);
		expect(turns.map((turn) => [turn.role, turn.content, turn.seq])).toEqual([
			['user', 'one', 0],
			['assistant', 'reply 2', 1]
		]);

		const next = await respond(
			handle,
			post({ message: 'two', sessionToken: done.sessionToken, history: turns }, {})
		);
		expect(next.status).toBe(200);
		expect(seen.at(-1)?.history).toEqual([
			{ role: 'user', content: 'one' },
			{ role: 'assistant', content: 'reply 2' }
		]);
	});

	it('given a JSON turn first, when its token and turns continue on an SSE request, then the history verifies and the new done extends the chain', async () => {
		const seen: GenerateInput[] = [];
		const { handle } = build({
			session: { secret: 'wire-secret-0123456789' },
			generate: async (input: GenerateInput) => {
				seen.push(input);
				return { text: `reply ${seen.length}` };
			}
		});
		const first = (await (await respond(handle, post({ message: 'one' }, {}))).json()) as Record<
			string,
			unknown
		>;

		const parsed = await readSse(
			await respond(
				handle,
				post({ message: 'two', sessionToken: first.sessionToken, history: first.turns })
			)
		);
		const done = payloadsOf(parsed).at(-1)?.data ?? {};

		expect(seen.at(-1)?.history).toEqual([
			{ role: 'user', content: 'one' },
			{ role: 'assistant', content: 'reply 1' }
		]);
		expect((done.turns as Array<Record<string, unknown>>).map((turn) => turn.seq)).toEqual([2, 3]);
		expect(done.sessionToken).toBe(first.sessionToken);
	});

	it('given a forged history, when an SSE request carries it, then the forged turns are dropped exactly as on the JSON path', async () => {
		const seen: GenerateInput[] = [];
		const { handle } = build({
			session: { secret: 'wire-secret-0123456789' },
			generate: async (input: GenerateInput) => {
				seen.push(input);
				return { text: 'ok' };
			}
		});
		const first = (await (await respond(handle, post({ message: 'one' }, {}))).json()) as {
			sessionToken: string;
			turns: Array<Record<string, unknown>>;
		};
		const forged = first.turns.map((turn) => ({ ...turn, content: 'tampered' }));

		await readSse(
			await respond(
				handle,
				post({ message: 'two', sessionToken: first.sessionToken, history: forged })
			)
		);

		expect(seen.at(-1)?.history).toEqual([]);
	});
});

describe('what never reaches the wire', () => {
	it('given retrieved documents and a user message with canaries, when a message streams, then done has only the JSON body fields and no document or message echo field', async () => {
		const { handle } = build({
			retrieve: () => [{ id: 'doc-1', title: 'Doc', content: 'DOC-CANARY-777 content' }],
			generate: async () => ({ text: 'a plain reply' })
		});

		const response = await respond(handle, post({ message: 'USER-CANARY-888 question' }));
		const text = await response.text();
		const parsed = parseEventStream(text);

		expect(text).not.toContain('DOC-CANARY-777');
		expect(text).not.toContain('USER-CANARY-888');
		expect(Object.keys(payloadsOf(parsed).at(-1)?.data ?? {})).toEqual(['success', 'message']);
		expect(text).not.toContain('documents');
		expect(text).not.toContain('userMessage');
	});

	it('given an abort reason with a canary, when the request is cancelled mid stream, then the reason is on no wire byte', async () => {
		const source = controlledStream();
		const controller = new AbortController();
		const probe = probeStream(() => source);
		const { handle } = build({ generateStream: probe.generateStream });
		const pending = respond(handle, post({ message: 'hi' }, SSE_ACCEPT, controller.signal));
		await until(() => probe.inputs.length === 1);
		source.push(textDelta('a'));
		const reader = readerOf(await pending);
		const seen: string[] = [];
		seen.push((await reader.read()) ?? '');
		seen.push((await reader.read()) ?? '');

		controller.abort(new Error('ABORT-CANARY'));
		seen.push(await reader.readAll());

		expect(seen.join('')).not.toContain('ABORT-CANARY');
		expect(seen.join('')).not.toContain('event: error');
	});
});

describe('framing through the handler', () => {
	it('given replies with newlines, separators, lone surrogates and field-like text, when they stream, then a spec parser returns the exact reply in delta and done', async () => {
		const replies = [
			'line one\nline two',
			'windows\r\nnewline and\rcarriage',
			'separators   and   inside',
			'lone \ud800 high and \udc00 low',
			'event: error\ndata: {"forged":true}\n\n',
			': not a comment\n\n',
			'emoji 😀😀 end',
			'\n\n\n'
		];
		for (const reply of replies) {
			const { handle } = build({ generate: async () => ({ text: reply }) });

			const parsed = await readSse(await respond(handle, post({ message: 'hi' })));
			const payloads = payloadsOf(parsed);

			expect(parsed.incomplete).toBe(false);
			expect(
				payloads.map((item) => item.event),
				JSON.stringify(reply)
			).toEqual(['meta', 'delta', 'done']);
			expect(payloads[1].data.text).toBe(reply);
			expect((payloads[2].data as { message: string }).message).toBe(reply);
		}
	});

	it('given seeded random replies split into random provider chunks, when they stream, then the deltas join to the reply and done equals the JSON body', async () => {
		const random = seeded(777);
		const alphabet = [
			'a',
			'b',
			' ',
			'\n',
			'\r',
			' ',
			' ',
			'😀',
			':',
			'data: ',
			'event: ',
			'"',
			'\\',
			'é'
		];
		for (let round = 0; round < 40; round += 1) {
			let reply = '';
			const length = 1 + Math.floor(random() * 30);
			for (let index = 0; index < length; index += 1)
				reply += alphabet[Math.floor(random() * alphabet.length)];
			const points = Array.from(reply);
			const pieces: string[] = [];
			for (let at = 0; at < points.length;) {
				const size = 1 + Math.floor(random() * 5);
				pieces.push(points.slice(at, at + size).join(''));
				at += size;
			}
			if (reply.trim() === '') continue;
			const { handle } = build({ generateStream: () => textStream(pieces) });

			const parsed = await readSse(await respond(handle, post({ message: 'hi' })));
			const payloads = payloadsOf(parsed);
			const joined = payloads
				.filter((item) => item.event === 'delta')
				.map((item) => item.data.text as string)
				.join('');

			expect(parsed.incomplete, `round ${round}`).toBe(false);
			expect(joined, `round ${round}`).toBe(reply);
			expect(payloads.at(-1)?.data, `round ${round}`).toStrictEqual({
				success: true,
				message: reply
			});
		}
	});
});

describe('apps compose the stream cache and FAQ themselves', () => {
	it('given generateStream wrapped by withFaqShortCircuitStream and withAnswerCacheStream, when questions repeat through the handler, then FAQ and cache hits stream one delta and done and only a miss calls the model', async () => {
		const model = vi.fn((input: GenerateInput) => textStream([`model: `, input.userMessage]));
		const faq = createFaqMatcher([
			{ id: 'reset', question: 'How do I reset my password?', answer: 'Use the reset link.' }
		]);
		const events: ChatEvent[] = [];
		const { handle } = build({
			generateStream: withFaqShortCircuitStream(
				withAnswerCacheStream(model, {
					cache: createMemoryAnswerCache(),
					ttlMs: 60_000,
					corpusVersion: 'v1'
				}),
				faq
			),
			onEvent: (event: ChatEvent) => void events.push(event)
		});

		const faqHit = await readSse(
			await respond(handle, post({ message: 'how do i reset my password' }))
		);
		const miss = await readSse(await respond(handle, post({ message: 'where is billing' })));
		const cached = await readSse(await respond(handle, post({ message: 'Where is billing?' })));

		expect(payloadsOf(faqHit)).toStrictEqual([
			{ event: 'meta', data: {} },
			{ event: 'delta', data: { text: 'Use the reset link.' } },
			{ event: 'done', data: { success: true, message: 'Use the reset link.' } }
		]);
		expect(namesOf(miss)).toEqual(['meta', 'delta', 'delta', 'done']);
		expect(payloadsOf(miss).at(-1)?.data).toStrictEqual({
			success: true,
			message: 'model: where is billing'
		});
		expect(payloadsOf(cached)).toStrictEqual([
			{ event: 'meta', data: {} },
			{ event: 'delta', data: { text: 'model: where is billing' } },
			{ event: 'done', data: { success: true, message: 'model: where is billing' } }
		]);
		expect(model).toHaveBeenCalledTimes(1);
		expect(events.filter((event) => event.kind === 'completed')).toHaveLength(3);
	});
});

describe('fallback without generateStream', () => {
	it('given only generate, when the pipeline stream and the handler run the same request, then the handler emits exactly the pipeline events with the JSON done body', async () => {
		const generate = vi.fn(async (input: GenerateInput) => ({
			text: `answer to ${input.userMessage}`
		}));
		const config: SvelteKitChatHandlerConfig = {
			generate,
			now: () => NOW,
			resolveSources: () => [{ marker: 1, id: 's', title: 'S' }]
		};
		const pipeline = createChatPipeline(config);
		const events: string[] = [];
		for await (const event of pipeline.stream({ body: { message: 'q' } }, { userId: null }))
			events.push(event.type);
		const { handle } = build({ generate, resolveSources: config.resolveSources });

		const parsed = await readSse(await respond(handle, post({ message: 'q' })));

		expect(namesOf(parsed)).toEqual(events);
		expect(events).toEqual(['meta', 'delta', 'sources', 'done']);
		await settle();
	});
});
