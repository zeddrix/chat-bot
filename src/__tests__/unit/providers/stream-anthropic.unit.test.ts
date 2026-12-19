import { describe, expect, it, vi } from 'vitest';
import { anthropic } from '../../../lib/providers/anthropic.js';
import type { AnthropicStreamOptions } from '../../../lib/providers/anthropic-stream.js';
import { ProviderError } from '../../../lib/providers/errors.js';
import type {
	AnthropicOptions,
	ProviderErrorCode,
	ProviderEvent,
	ProviderRequest,
	ProviderStreamEvent,
	ProviderTool
} from '../../../lib/providers/types.js';
import { collect, text } from './stream-harness.js';
import {
	MESSAGE_STOP,
	PING,
	abortError,
	blockStop,
	controlledStream,
	errorEvent,
	fakeClient,
	jsonDelta,
	messageDelta,
	messageStart,
	textDelta,
	textStart,
	toolStart,
	toolTurn,
	turn,
	type CreateCall,
	type FakeStream,
	type Reply
} from './anthropic-stream-harness.js';

const T0 = Date.UTC(2026, 11, 19, 10, 0, 0);
const REQUEST: ProviderRequest = {
	system: 'Fixed support prompt.',
	messages: [
		{ role: 'user', content: 'Can I pay by card?' },
		{ role: 'assistant', content: 'Yes.' },
		{ role: 'user', content: 'Which cards?' }
	]
};
const TOOLS: ProviderTool[] = [
	{
		name: 'find_song',
		description: 'Look up a song.',
		parameters: {
			type: 'object',
			properties: { query: { type: 'string' } },
			required: ['query']
		}
	}
];

function setup(
	script: ReadonlyArray<unknown> | ((index: number) => Reply),
	options: Partial<AnthropicOptions> = {}
) {
	const fake = fakeClient((_, index) =>
		typeof script === 'function' ? script(index) : controlledStream(script)
	);
	const sink: ProviderEvent[] = [];
	const provider = anthropic({
		client: fake.client,
		now: () => T0,
		onEvent: (item) => void sink.push(item),
		...options
	});
	return { ...fake, provider, sink };
}

async function failure(iterable: AsyncIterable<ProviderStreamEvent>): Promise<ProviderError> {
	const { error } = await collect(iterable);
	if (!error) throw new Error('expected the stream to fail');
	return error;
}

function apiError(status: number, headers?: Record<string, string>, name = 'APIError') {
	return Object.assign(new Error(`status ${status}`), { status, headers, name });
}

describe('anthropic stream request', () => {
	it('given defaults, when streaming, then it sends the generate request plus stream true with an internal signal and the configured timeout', async () => {
		const generateCreate = vi.fn(async () => ({
			model: 'claude-opus-5-5',
			content: [{ type: 'text', text: 'ok' }],
			stop_reason: 'end_turn',
			usage: { input_tokens: 1, output_tokens: 1 }
		}));
		const reference = anthropic({
			client: { beta: { messages: { create: generateCreate } } },
			now: () => T0
		});
		await reference.generate(REQUEST);
		const baseline = (generateCreate.mock.calls[0] as unknown as [Record<string, unknown>])[0];

		const { provider, calls } = setup(turn(['Visa.']));
		const caller = new AbortController();
		await collect(provider.stream!({ ...REQUEST, signal: caller.signal }));

		expect(calls).toHaveLength(1);
		const sent: CreateCall = calls[0];
		expect(sent.params).toStrictEqual({ ...baseline, stream: true });
		expect(calls[0].options?.timeout).toBe(30_000);
		expect(calls[0].options?.signal).toBeInstanceOf(AbortSignal);
		expect(calls[0].options?.signal).not.toBe(caller.signal);
	});

	it('given tools, rounds, a final step and strict tools, when streaming, then the body matches generate for the same request', async () => {
		const request: ProviderRequest = {
			...REQUEST,
			maxTokens: 300,
			tools: TOOLS,
			toolChoice: 'none',
			toolRounds: [
				{
					text: 'Let me look.',
					calls: [{ id: 'toolu_1', name: 'find_song', arguments: '{"query":"seven"}' }],
					results: [{ content: '<tool_result name="find_song" status="ok">{}</tool_result>' }]
				}
			]
		};
		const generateCreate = vi.fn(async () => ({
			content: [{ type: 'text', text: 'done' }],
			stop_reason: 'end_turn',
			usage: {}
		}));
		await anthropic({
			client: { beta: { messages: { create: generateCreate } } },
			strictTools: true,
			effort: 'high',
			fallbacks: null,
			cacheSystem: false,
			model: 'claude-custom'
		}).generate(request);
		const baseline = (generateCreate.mock.calls[0] as unknown as [Record<string, unknown>])[0];

		const { provider, calls } = setup(turn(['done']), {
			strictTools: true,
			effort: 'high',
			fallbacks: null,
			cacheSystem: false,
			model: 'claude-custom'
		});
		await collect(provider.stream!(request));

		expect(calls[0].params).toStrictEqual({ ...baseline, stream: true });
		expect(calls[0].params.tool_choice).toEqual({ type: 'none' });
	});

	it('given invalid tool rounds, when streaming, then BAD_REQUEST is thrown before any call', async () => {
		const { provider, create } = setup(turn(['x']));
		const error = await failure(
			provider.stream!({ ...REQUEST, tools: TOOLS, toolRounds: [{ text: 1 } as never] })
		);

		expect(error.code).toBe('BAD_REQUEST');
		expect(create).not.toHaveBeenCalled();
	});

	it('given a signal that is already aborted, when streaming, then ABORTED is thrown without loading the SDK or calling', async () => {
		const loadSdk = vi.fn(async () => ({}));
		const controller = new AbortController();
		controller.abort();
		const provider = anthropic({ loadSdk });
		const error = await failure(provider.stream!({ ...REQUEST, signal: controller.signal }));

		expect(error.code).toBe('ABORTED');
		expect(loadSdk).not.toHaveBeenCalled();
	});

	it('given an iterator that was never advanced, when it is returned, then nothing is loaded or requested', async () => {
		const loadSdk = vi.fn(async () => ({}));
		const iterator = anthropic({ loadSdk }).stream!(REQUEST)[Symbol.asyncIterator]();
		await iterator.return?.();

		expect(loadSdk).not.toHaveBeenCalled();
	});
});

describe('anthropic stream events', () => {
	it('given a text answer, when streamed, then deltas arrive in order followed by usage and done', async () => {
		const { provider } = setup(turn(['Visa', ' and Mastercard.'], { input: 120, output: 9 }));
		const result = await collect(provider.stream!(REQUEST));

		expect(result.error).toBeUndefined();
		expect(result.events).toEqual([
			{ type: 'delta', text: 'Visa' },
			{ type: 'delta', text: ' and Mastercard.' },
			{ type: 'usage', inputTokens: 120, outputTokens: 9 },
			{ type: 'done', provider: 'anthropic', model: 'claude-opus-5-5' }
		]);
	});

	it('given a stream that is still open, when the first delta arrives, then it is yielded before the stream ends', async () => {
		const live = controlledStream([messageStart(), textStart(0), textDelta(0, 'Hel')], {
			end: 'stall'
		});
		const { provider } = setup(() => live);
		const iterator = provider.stream!(REQUEST)[Symbol.asyncIterator]();
		const first = await iterator.next();

		expect(first.value).toEqual({ type: 'delta', text: 'Hel' });
		live.push(textDelta(0, 'lo'));
		expect((await iterator.next()).value).toEqual({ type: 'delta', text: 'lo' });
		await iterator.return?.();
		expect(live.state.returns).toBe(1);
	});

	it('given a fallback model that served the answer, when streamed, then done names it and the attempt event records servedBy', async () => {
		const { provider, sink } = setup(turn(['x'], { model: 'claude-fallback-1' }));
		const result = await collect(provider.stream!(REQUEST));

		expect(result.events.at(-1)).toEqual({
			type: 'done',
			provider: 'anthropic',
			model: 'claude-fallback-1'
		});
		expect(sink).toHaveLength(1);
		expect(sink[0]).toMatchObject({ outcome: 'ok', servedBy: 'claude-fallback-1', streamed: true });
	});

	it('given one sided or missing usage, when streamed, then the usage event carries what exists and none is sent without counts', async () => {
		const onlyOutput = setup([
			messageStart(),
			textStart(0),
			textDelta(0, 'a'),
			messageDelta({ output: 4 }),
			MESSAGE_STOP
		]);
		const none = setup([
			{ type: 'message_start', message: { model: 'claude-opus-5-5' } },
			textDelta(0, 'a'),
			messageDelta({ stopReason: 'end_turn' }),
			MESSAGE_STOP
		]);

		expect(
			(await collect(onlyOutput.provider.stream!(REQUEST))).events.filter((e) => e.type === 'usage')
		).toEqual([{ type: 'usage', outputTokens: 4 }]);
		expect((await collect(none.provider.stream!(REQUEST))).events.map((e) => e.type)).toEqual([
			'delta',
			'done'
		]);
	});

	it('given tools were requested and the model calls one, when streamed, then the preamble is a live delta and tool_calls come after the deltas and before usage', async () => {
		const { provider } = setup(
			toolTurn([{ id: 'toolu_1', name: 'find_song', input: ['{"query"', ':"seven"}'] }], {
				preamble: ['Let me ', 'check.'],
				input: 50,
				output: 12
			})
		);
		const result = await collect(provider.stream!({ ...REQUEST, tools: TOOLS }));

		expect(result.events).toEqual([
			{ type: 'delta', text: 'Let me ' },
			{ type: 'delta', text: 'check.' },
			{
				type: 'tool_calls',
				calls: [{ id: 'toolu_1', name: 'find_song', arguments: '{"query":"seven"}' }]
			},
			{ type: 'usage', inputTokens: 50, outputTokens: 12 },
			{ type: 'done', provider: 'anthropic', model: 'claude-opus-5-5' }
		]);
	});

	it('given tool use blocks and two calls, when streamed, then calls keep their block order and an empty input is an empty object', async () => {
		const { provider } = setup(
			toolTurn([
				{ id: 'toolu_1', name: 'find_song', input: ['{"query":"a"}'] },
				{ id: 'toolu_2', name: 'find_song', input: [] }
			])
		);
		const result = await collect(provider.stream!({ ...REQUEST, tools: TOOLS }));
		const calls = result.events.flatMap((e) => (e.type === 'tool_calls' ? e.calls : []));

		expect(calls).toEqual([
			{ id: 'toolu_1', name: 'find_song', arguments: '{"query":"a"}' },
			{ id: 'toolu_2', name: 'find_song', arguments: '{}' }
		]);
	});

	it('given static tools but no tools in the request, when the model emits a tool block with text, then only the text is streamed', async () => {
		const events = [
			messageStart(),
			textStart(0),
			textDelta(0, 'Hello'),
			blockStop(0),
			toolStart(1, 'toolu_1', 'builtin'),
			jsonDelta(1, '{}'),
			blockStop(1),
			messageDelta({ stopReason: 'tool_use' }),
			MESSAGE_STOP
		];
		const { provider } = setup(events, { tools: [{ name: 'builtin' }] });
		const result = await collect(provider.stream!(REQUEST));

		expect(result.events.map((e) => e.type)).toEqual(['delta', 'done']);
	});

	it('given a tool block with no text and no tools requested, when streamed, then the empty answer is UNAVAILABLE', async () => {
		const { provider } = setup(toolTurn([{ id: 'toolu_1', name: 'x', input: ['{}'] }]));
		const error = await failure(provider.stream!(REQUEST));

		expect(error.code).toBe('UNAVAILABLE');
		expect(error.category).toBe('empty');
	});

	it('given a tool block cut off by max tokens, when streamed with tools, then no tool_calls are sent and the text still ends the stream', async () => {
		const events = [
			messageStart(),
			textStart(0),
			textDelta(0, 'Partial'),
			blockStop(0),
			toolStart(1, 'toolu_1', 'find_song'),
			jsonDelta(1, '{"que'),
			messageDelta({ stopReason: 'max_tokens' }),
			MESSAGE_STOP
		];
		const { provider } = setup(events);
		const result = await collect(provider.stream!({ ...REQUEST, tools: TOOLS }));

		expect(result.events.map((e) => e.type)).toEqual(['delta', 'done']);
	});

	it.each(['end_turn', 'max_tokens', 'stop_sequence', 'pause_turn'])(
		'given the stop reason %s, when streamed, then the stream ends normally with done',
		async (stopReason) => {
			const { provider } = setup(turn(['text'], { stopReason }));
			const result = await collect(provider.stream!(REQUEST));

			expect(result.error).toBeUndefined();
			expect(result.events.at(-1)?.type).toBe('done');
		}
	);

	it('given a stream with message_stop but no stop reason, when streamed, then it is accepted as finished', async () => {
		const { provider } = setup([messageStart(), textStart(0), textDelta(0, 'ok'), MESSAGE_STOP]);
		const result = await collect(provider.stream!(REQUEST));

		expect(result.error).toBeUndefined();
		expect(text(result.events)).toBe('ok');
	});

	it('given events after message_stop, when streamed, then they are never read and the stream is closed once', async () => {
		const live = controlledStream([...turn(['a']), textDelta(0, 'late'), PING]);
		const { provider } = setup(() => live);
		const result = await collect(provider.stream!(REQUEST));

		expect(text(result.events)).toBe('a');
		expect(live.state.returns).toBe(1);
	});

	it('given blank output, only pings or no events at all, when streamed, then it throws UNAVAILABLE empty or truncated', async () => {
		const blank = await failure(setup(turn([' ', '\n'])).provider.stream!(REQUEST));
		const usageOnly = await failure(
			setup([messageStart({ input: 5 }), messageDelta({ output: 1 }), MESSAGE_STOP]).provider
				.stream!(REQUEST)
		);
		const nothing = await failure(setup([]).provider.stream!(REQUEST));
		const pings = await failure(setup([PING, PING]).provider.stream!(REQUEST));

		expect([blank.code, blank.category]).toEqual(['UNAVAILABLE', 'empty']);
		expect([usageOnly.code, usageOnly.category]).toEqual(['UNAVAILABLE', 'empty']);
		expect([nothing.code, nothing.category]).toEqual(['UNAVAILABLE', 'truncated']);
		expect([pings.code, pings.category]).toEqual(['UNAVAILABLE', 'truncated']);
	});

	it('given a stream cut off after a delta, when it ends without a stop, then the delta was delivered and the stream throws truncated', async () => {
		const { provider } = setup([messageStart(), textStart(0), textDelta(0, 'half')]);
		const result = await collect(provider.stream!(REQUEST));

		expect(text(result.events)).toBe('half');
		expect(result.events.map((e) => e.type)).toEqual(['delta']);
		expect(result.error?.code).toBe('UNAVAILABLE');
		expect(result.error?.category).toBe('truncated');
	});
});

describe('anthropic stream refusal', () => {
	it('given a refusal before any text, when streamed, then REFUSED is thrown with the category and the attempt is recorded as refused', async () => {
		const { provider, sink } = setup([
			messageStart(),
			messageDelta({ stopReason: 'refusal', category: 'cyber' }),
			MESSAGE_STOP
		]);
		const result = await collect(provider.stream!(REQUEST));

		expect(result.events).toEqual([]);
		expect(result.error?.code).toBe('REFUSED');
		expect(result.error?.category).toBe('cyber');
		expect(sink).toHaveLength(1);
		expect(sink[0]).toMatchObject({ outcome: 'refused', category: 'cyber', streamed: true });
	});

	it('given a refusal after the first delta, when streamed, then the delta stays delivered and REFUSED is thrown with no usage or done', async () => {
		const { provider } = setup([
			messageStart({ input: 9 }),
			textStart(0),
			textDelta(0, 'I can help with'),
			blockStop(0),
			messageDelta({ stopReason: 'refusal', output: 4 }),
			MESSAGE_STOP
		]);
		const result = await collect(provider.stream!(REQUEST));

		expect(result.events).toEqual([{ type: 'delta', text: 'I can help with' }]);
		expect(result.error?.code).toBe('REFUSED');
		expect(result.error?.category).toBeUndefined();
	});
});

describe('anthropic stream errors', () => {
	it.each([
		['overloaded_error', 'UNAVAILABLE'],
		['rate_limit_error', 'RATE_LIMITED'],
		['authentication_error', 'UNAUTHORIZED'],
		['permission_error', 'UNAUTHORIZED'],
		['invalid_request_error', 'BAD_REQUEST'],
		['api_error', 'UNAVAILABLE'],
		['something_new', 'UNAVAILABLE']
	] as Array<[string, ProviderErrorCode]>)(
		'given the error event %s before and after a delta, when streamed, then it throws %s with category stream_error and no cause',
		async (type, code) => {
			const before = setup([messageStart(), errorEvent(type, 'sk-ant-SECRET body')]);
			const after = setup([
				messageStart(),
				textStart(0),
				textDelta(0, 'partial'),
				errorEvent(type, 'sk-ant-SECRET body')
			]);
			const early = await collect(before.provider.stream!(REQUEST));
			const late = await collect(after.provider.stream!(REQUEST));

			expect(early.events).toEqual([]);
			expect(late.events).toEqual([{ type: 'delta', text: 'partial' }]);
			for (const error of [early.error, late.error]) {
				expect(error?.code).toBe(code);
				expect(error?.category).toBe('stream_error');
				expect(error?.cause).toBeUndefined();
				expect(`${error?.message}${String(error)}${error?.stack}`).not.toContain('SECRET');
			}
			expect(JSON.stringify([before.sink, after.sink])).not.toContain('SECRET');
		}
	);

	it.each([
		[400, 'BAD_REQUEST'],
		[401, 'UNAUTHORIZED'],
		[403, 'UNAUTHORIZED'],
		[413, 'BAD_REQUEST'],
		[422, 'BAD_REQUEST'],
		[429, 'RATE_LIMITED'],
		[500, 'UNAVAILABLE'],
		[529, 'UNAVAILABLE']
	] as Array<[number, ProviderErrorCode]>)(
		'given a request that fails with status %s, when streamed, then it maps like generate to %s',
		async (status, code) => {
			const fail = apiError(status, { 'retry-after': '7' });
			const streamed = setup(() => fail);
			const generated = fakeClient(() => fail);
			const reference = anthropic({ client: generated.client, now: () => T0 });
			const expected = await reference.generate(REQUEST).catch((error: ProviderError) => error);
			const error = await failure(streamed.provider.stream!(REQUEST));

			expect(error.code).toBe(code);
			expect(error.status).toBe(status);
			expect(error.code).toBe((expected as ProviderError).code);
			expect(error.retryAfterMs).toBe((expected as ProviderError).retryAfterMs);
			expect(streamed.sink).toHaveLength(1);
			expect(streamed.sink[0]).toMatchObject({ streamed: true, status });
		}
	);

	it('given SDK abort and connection timeout errors and a plain network error, when the request fails, then they map to ABORTED, TIMEOUT and UNAVAILABLE', async () => {
		const aborted = await failure(setup(() => abortError()).provider.stream!(REQUEST));
		const timeout = await failure(
			setup(() => apiError(0, undefined, 'APIConnectionTimeoutError')).provider.stream!(REQUEST)
		);
		const network = await failure(
			setup(() => new TypeError('fetch failed')).provider.stream!(REQUEST)
		);

		expect(aborted.code).toBe('ABORTED');
		expect(timeout.code).toBe('TIMEOUT');
		expect(network.code).toBe('UNAVAILABLE');
	});

	it('given the SDK iterator throws mid stream, when streamed, then delivered deltas stay and the typed error follows without a restart', async () => {
		const statusError = setup(() =>
			controlledStream(turn(['a']).slice(0, 3), { end: 'error', error: apiError(529) })
		);
		const plain = setup(() => controlledStream(turn(['a']).slice(0, 3), { end: 'error' }));
		const first = await collect(statusError.provider.stream!(REQUEST));
		const second = await collect(plain.provider.stream!(REQUEST));

		expect(text(first.events)).toBe('a');
		expect([first.error?.code, first.error?.status]).toEqual(['UNAVAILABLE', 529]);
		expect(text(second.events)).toBe('a');
		expect([second.error?.code, second.error?.category]).toEqual(['UNAVAILABLE', 'read_error']);
		expect(statusError.calls).toHaveLength(1);
		expect(plain.calls).toHaveLength(1);
	});

	it('given a stream that fails before any event, when it throws, then nothing is retried and the stream was closed once', async () => {
		const live: FakeStream = controlledStream([], { end: 'error' });
		const { provider, calls } = setup(() => live);
		const error = await failure(provider.stream!(REQUEST));

		expect(error.category).toBe('read_error');
		expect(calls).toHaveLength(1);
		expect(live.state.returns).toBe(1);
	});

	it('given a reply that is not an async iterable, when streamed, then it throws UNAVAILABLE no_body', async () => {
		const nullish = await failure(setup(() => ({ raw: null })).provider.stream!(REQUEST));
		const odd = await failure(setup(() => ({ raw: { nothing: true } })).provider.stream!(REQUEST));

		expect([odd.code, odd.category]).toEqual(['UNAVAILABLE', 'no_body']);
		expect([nullish.code, nullish.category]).toEqual(['UNAVAILABLE', 'no_body']);
	});

	it('given the SDK cannot be loaded, when streamed, then SDK_MISSING is thrown on the first pull and a later stream retries the load', async () => {
		const loadSdk = vi.fn(async () => {
			throw new Error('Cannot find package');
		});
		const provider = anthropic({ loadSdk });
		const stream = provider.stream!(REQUEST);
		expect(loadSdk).not.toHaveBeenCalled();
		const first = await failure(stream);
		const second = await failure(provider.stream!(REQUEST));

		expect(first.code).toBe('SDK_MISSING');
		expect(second.code).toBe('SDK_MISSING');
		expect(loadSdk).toHaveBeenCalledTimes(2);
	});

	it('given a loaded SDK class, when two streams start together, then one client is built and both complete', async () => {
		const events = turn(['ok']);
		const constructed = vi.fn();
		class FakeSdk {
			beta = {
				messages: {
					create: vi.fn(async () => controlledStream(events))
				}
			};
			constructor(init: Record<string, unknown>) {
				constructed(init);
			}
		}
		const loadSdk = vi.fn(async () => ({ default: FakeSdk }));
		const provider = anthropic({ loadSdk, apiKey: 'sk-ant-KEY' });
		const [a, b] = await Promise.all([
			collect(provider.stream!(REQUEST)),
			collect(provider.stream!(REQUEST))
		]);

		expect(a.error ?? b.error).toBeUndefined();
		expect(loadSdk).toHaveBeenCalledTimes(1);
		expect(constructed).toHaveBeenCalledTimes(1);
		expect(constructed).toHaveBeenCalledWith({ apiKey: 'sk-ant-KEY' });
	});

	it('given events that are not objects, when streamed, then they are skipped, counted and the answer still completes', async () => {
		const { provider, sink } = setup([null, 'raw secret text', ...turn(['fine']), { type: 7 }]);
		const result = await collect(provider.stream!(REQUEST));

		expect(text(result.events)).toBe('fine');
		expect(result.error).toBeUndefined();
		expect(sink[0].malformedChunks).toBe(2);
		expect(JSON.stringify(sink)).not.toContain('secret');
	});

	it('given non object events before a failing stream, when it throws, then the attempt event still counts them without echoing them', async () => {
		const { provider, sink } = setup([
			null,
			'raw secret text',
			messageStart(),
			errorEvent('api_error')
		]);
		const result = await collect(provider.stream!(REQUEST));

		expect(result.error?.code).toBe('UNAVAILABLE');
		expect(sink[0].malformedChunks).toBe(2);
		expect(JSON.stringify(sink)).not.toContain('secret');
	});

	it('given output above the cap, when streamed, then it throws UNAVAILABLE output_limit and the stream is closed once', async () => {
		const live = controlledStream(
			[
				messageStart(),
				textStart(0),
				textDelta(0, '12345'),
				textDelta(0, '67890'),
				textDelta(0, '1')
			],
			{ end: 'stall' }
		);
		const { provider } = setup(() => live, { maxOutputChars: 10 });
		const result = await collect(provider.stream!(REQUEST));

		expect(text(result.events)).toBe('1234567890');
		expect([result.error?.code, result.error?.category]).toEqual(['UNAVAILABLE', 'output_limit']);
		expect(live.state.returns).toBe(1);
	});

	it('given invalid stream options, when the provider is built, then it throws a TypeError', () => {
		for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '5']) {
			expect(() => anthropic({ maxOutputChars: bad as number })).toThrow(TypeError);
			expect(() => anthropic({ firstByteTimeoutMs: bad as number })).toThrow(TypeError);
			expect(() => anthropic({ idleTimeoutMs: bad as number })).toThrow(TypeError);
		}
		expect(() => anthropic({ maxOutputChars: 1.5 })).toThrow(TypeError);
		expect(() => anthropic({ firstByteTimeoutMs: 1.5, idleTimeoutMs: 0.5 })).not.toThrow();
		const streamOptions: AnthropicStreamOptions = {
			maxOutputChars: 1,
			firstByteTimeoutMs: 1,
			idleTimeoutMs: 1
		};
		expect(() => anthropic(streamOptions)).not.toThrow();
	});
});

describe('anthropic stream attempt events', () => {
	it('given a successful stream, when it ends, then exactly one content free attempt event is sent with tokens and the injected duration', async () => {
		let tick = T0;
		const { provider, sink } = setup(turn(['Secret answer text'], { input: 7, output: 3 }), {
			now: () => (tick += 5),
			apiKey: 'sk-ant-KEY'
		});
		await collect(provider.stream!(REQUEST));

		expect(sink).toHaveLength(1);
		expect(sink[0]).toEqual({
			kind: 'attempt',
			provider: 'anthropic',
			model: 'claude-opus-5-5',
			outcome: 'ok',
			durationMs: 5,
			streamed: true,
			inputTokens: 7,
			outputTokens: 3
		});
		expect(JSON.stringify(sink)).not.toContain('Secret');
	});

	it('given a sink that throws or rejects, when the stream runs, then the answer is unaffected', async () => {
		const throwing = anthropic({
			client: fakeClient(() => controlledStream(turn(['ok']))).client,
			onEvent: () => {
				throw new Error('sink broke');
			}
		});
		const rejecting = anthropic({
			client: fakeClient(() => controlledStream(turn(['ok']))).client,
			onEvent: () => Promise.reject(new Error('sink rejected'))
		});

		expect((await collect(throwing.stream!(REQUEST))).error).toBeUndefined();
		expect((await collect(rejecting.stream!(REQUEST))).error).toBeUndefined();
	});

	it('given a failing stream, when it throws, then exactly one attempt event carries the outcome and never the content', async () => {
		const { provider, sink } = setup([
			messageStart(),
			textDelta(0, 'visible text'),
			errorEvent('overloaded_error')
		]);
		await collect(provider.stream!(REQUEST));

		expect(sink).toHaveLength(1);
		expect(sink[0]).toMatchObject({
			outcome: 'unavailable',
			streamed: true,
			category: 'stream_error'
		});
		expect(JSON.stringify(sink)).not.toContain('visible');
	});
});

describe('anthropic stream leakage', () => {
	it('given failures that echo keys, prompts and bodies, when streamed, then errors and events carry codes only', async () => {
		const prompt = 'Which cards?';
		const leaky = Object.assign(new Error(`401 sk-ant-LEAK ${prompt} {"body":"upstream"}`), {
			status: 401,
			name: 'APIError'
		});
		const results = await Promise.all([
			collect(setup(() => leaky, { apiKey: 'sk-ant-KEY' }).provider.stream!(REQUEST)),
			collect(
				setup([messageStart(), errorEvent('api_error', `sk-ant-LEAK ${prompt}`)]).provider.stream!(
					REQUEST
				)
			),
			collect(setup([messageStart(), textDelta(0, 'x')]).provider.stream!(REQUEST))
		]);

		for (const { error } of results) {
			expect(error).toBeInstanceOf(ProviderError);
			expect(error?.message).toBe(`anthropic provider failed: ${error?.code}`);
			expect(`${error?.message}${String(error)}`).not.toMatch(/LEAK|upstream|Which cards/);
			expect(Object.keys(error ?? {}).filter((key) => key !== 'cause')).toEqual(
				expect.not.arrayContaining(['body', 'headers'])
			);
		}
		const withEvents = setup([messageStart(), errorEvent('api_error', `sk-ant-LEAK ${prompt}`)], {
			apiKey: 'sk-ant-KEY'
		});
		await collect(withEvents.provider.stream!(REQUEST));
		expect(JSON.stringify(withEvents.sink)).not.toMatch(/LEAK|KEY|Which cards|Fixed support/);
	});
});
