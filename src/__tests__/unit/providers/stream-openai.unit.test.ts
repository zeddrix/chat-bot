import { getEventListeners } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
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
	collect,
	controlled,
	delta,
	event,
	fakeFetch,
	finishChunk,
	streamResponse,
	text,
	toolChunk,
	usageChunk,
	type BodyState
} from './stream-harness.js';

interface RingLog {
	record: number;
	release: number;
	order: string[];
}

const spies = vi.hoisted(() => ({
	rings: [] as Array<{ record: number; release: number; order: string[] }>
}));

vi.mock('../../../lib/providers/keyring.js', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../../lib/providers/keyring.js')>();
	return {
		...actual,
		createKeyring: (...args: Parameters<typeof actual.createKeyring>) => {
			const ring = actual.createKeyring(...args);
			const log: RingLog = { record: 0, release: 0, order: [] };
			spies.rings.push(log);
			return {
				size: ring.size,
				acquire: ring.acquire,
				record: async (...rest: Parameters<typeof ring.record>) => {
					log.record += 1;
					log.order.push('record');
					return ring.record(...rest);
				},
				release: (lease: Parameters<typeof ring.release>[0]) => {
					log.release += 1;
					log.order.push('release');
					ring.release(lease);
				}
			};
		}
	};
});

vi.setConfig({ testTimeout: 30_000 });

const M1 = 'llama-3.3-70b-versatile';
const M2 = 'llama-3.1-8b-instant';
const REQUEST: ProviderRequest = { messages: [{ role: 'user', content: 'Hello there' }] };
const KEY_A = 'gsk_key_a_secret';
const KEY_B = 'gsk_key_b_secret';
const GROUP = { group: 'acct' };
const ONE_LEFT = { 'x-ratelimit-remaining-requests': '1', 'x-ratelimit-reset-requests': '60s' };

function make(options: Partial<OpenAICompatibleOptions> = {}) {
	return openAICompatible({
		name: 'zorin',
		baseUrl: 'https://llm.example.test/v1',
		models: [M1],
		...options
	});
}

function sink() {
	const list: ProviderEvent[] = [];
	return { list, onEvent: (item: ProviderEvent) => void list.push(item) };
}

function ok(
	chunks: ReadonlyArray<string | Uint8Array>,
	extra: { headers?: Record<string, string>; state?: BodyState } = {}
) {
	return streamResponse(chunks, extra);
}

const GOOD = [delta('Hello'), delta(' world'), finishChunk(), usageChunk(11, 3), DONE];

beforeEach(() => {
	spies.rings.length = 0;
});

describe('openAICompatible.stream request body', () => {
	it('given a plain request, when streamed, then the exact body is sent with stream true and include_usage', async () => {
		const { fetch, calls } = fakeFetch(() => ok(GOOD));
		const provider = make({ fetch, keys: [KEY_A] });

		await collect(
			provider.stream!({
				system: 'Be brief.',
				messages: [
					{ role: 'user', content: 'Hi' },
					{ role: 'assistant', content: 'Hello' },
					{ role: 'user', content: 'Where are settings?' }
				],
				maxTokens: 123
			})
		);

		expect(calls).toHaveLength(1);
		expect(calls[0].url).toBe('https://llm.example.test/v1/chat/completions');
		expect(calls[0].headers).toEqual({
			'Content-Type': 'application/json',
			Authorization: `Bearer ${KEY_A}`
		});
		expect(calls[0].bodyText).toBe(
			JSON.stringify({
				model: M1,
				messages: [
					{ role: 'system', content: 'Be brief.' },
					{ role: 'user', content: 'Hi' },
					{ role: 'assistant', content: 'Hello' },
					{ role: 'user', content: 'Where are settings?' }
				],
				temperature: 0.2,
				max_tokens: 123,
				stream: true,
				stream_options: { include_usage: true }
			})
		);
	});

	it('given defaults and options, when streamed, then temperature, max_tokens and headers follow the same rules as generate', async () => {
		const { fetch, calls } = fakeFetch(() => ok(GOOD));
		await collect(make({ fetch }).stream!(REQUEST));
		expect(calls[0].body).toMatchObject({ temperature: 0.2, max_tokens: 500 });
		expect(calls[0].headers.Authorization).toBeUndefined();

		const custom = fakeFetch(() => ok(GOOD));
		await collect(
			make({ fetch: custom.fetch, temperature: 0.7, maxTokens: 64, headers: { 'X-App': 'chat' } })
				.stream!(REQUEST)
		);
		expect(custom.calls[0].body).toMatchObject({ temperature: 0.7, max_tokens: 64 });
		expect(custom.calls[0].headers['X-App']).toBe('chat');
	});

	it('given the same request, when generate and stream build their bodies, then they differ only in stream and stream_options', async () => {
		const generated = fakeFetch(
			() =>
				new Response(JSON.stringify({ choices: [{ message: { content: 'x' } }] }), { status: 200 })
		);
		const streamed = fakeFetch(() => ok(GOOD));
		const options = { extraBody: { top_p: 0.9 }, strictTools: true };
		const request: ProviderRequest = {
			system: 'S',
			messages: [{ role: 'user', content: 'Q' }],
			maxTokens: 50,
			tools: [
				{
					name: 'lookup',
					description: 'Find',
					parameters: { type: 'object', properties: {}, additionalProperties: false }
				}
			],
			toolChoice: 'none',
			toolRounds: [
				{
					text: 'looking',
					calls: [{ id: 'c1', name: 'lookup', arguments: '{}' }],
					results: [{ content: 'found' }]
				}
			]
		};
		await make({ fetch: generated.fetch, ...options }).generate(request);
		await collect(make({ fetch: streamed.fetch, ...options }).stream!(request));

		const { stream: wasStream, ...generateRest } = generated.calls[0].body;
		const {
			stream: isStream,
			stream_options: streamOptions,
			...streamRest
		} = streamed.calls[0].body;
		expect(wasStream).toBe(false);
		expect(isStream).toBe(true);
		expect(streamOptions).toEqual({ include_usage: true });
		expect(streamRest).toEqual(generateRest);
		expect(Object.keys(streamed.calls[0].body)).toEqual([
			'top_p',
			'model',
			'messages',
			'temperature',
			'max_tokens',
			'stream',
			'stream_options',
			'tools',
			'tool_choice'
		]);
	});

	it('given extraBody with a stream_options object, when streamed, then other options survive and include_usage is forced true', async () => {
		const { fetch, calls } = fakeFetch(() => ok(GOOD));
		await collect(
			make({
				fetch,
				extraBody: {
					chat_template_kwargs: { enable_thinking: false },
					stream_options: { continuous_usage_stats: true, include_usage: false }
				}
			}).stream!(REQUEST)
		);
		expect(calls[0].body.chat_template_kwargs).toEqual({ enable_thinking: false });
		expect(calls[0].body.stream_options).toEqual({
			continuous_usage_stats: true,
			include_usage: true
		});
		expect(calls[0].body.stream).toBe(true);
	});

	it('given reserved extraBody keys, when created, then it still throws exactly as before', () => {
		for (const key of ['model', 'messages', 'stream', 'temperature', 'max_tokens']) {
			expect(() => make({ extraBody: { [key]: 1 } })).toThrow(TypeError);
		}
		expect(() => make({ extraBody: { stream_options: { include_usage: false } } })).not.toThrow();
	});

	it('given no tools, when streamed, then the body carries no tool fields; given a generate call, then it still sends stream false', async () => {
		const streamed = fakeFetch(() => ok(GOOD));
		await collect(make({ fetch: streamed.fetch }).stream!(REQUEST));
		expect(streamed.calls[0].body.tools).toBeUndefined();
		expect(streamed.calls[0].body.tool_choice).toBeUndefined();

		const generated = fakeFetch(
			() => new Response(JSON.stringify({ choices: [{ message: { content: 'x' } }] }))
		);
		await make({ fetch: generated.fetch }).generate(REQUEST);
		expect(generated.calls[0].body.stream).toBe(false);
		expect(generated.calls[0].body.stream_options).toBeUndefined();
	});

	it('given malformed tool rounds, when streamed, then it fails BAD_REQUEST before any fetch', async () => {
		const { fetch, calls } = fakeFetch(() => ok(GOOD));
		const result = await collect(
			make({ fetch }).stream!({
				...REQUEST,
				tools: [{ name: 't', description: 'd', parameters: { type: 'object' } }],
				toolRounds: [{ text: 1, calls: [], results: [] } as never]
			})
		);
		expect(result.error?.code).toBe('BAD_REQUEST');
		expect(calls).toHaveLength(0);
	});

	it('given bad stream options, when created, then it throws a TypeError and good values are accepted', () => {
		for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '5' as unknown as number]) {
			expect(() => make({ idleTimeoutMs: bad })).toThrow(TypeError);
		}
		for (const bad of [
			0,
			-1,
			1.5,
			Number.NaN,
			Number.POSITIVE_INFINITY,
			'5' as unknown as number
		]) {
			expect(() => make({ maxOutputChars: bad })).toThrow(TypeError);
			expect(() => make({ maxSseLineChars: bad })).toThrow(TypeError);
			expect(() => make({ maxStreamBytes: bad })).toThrow(TypeError);
		}
		expect(() =>
			make({ idleTimeoutMs: 1, maxOutputChars: 1, maxSseLineChars: 1, maxStreamBytes: 1 })
		).not.toThrow();
	});
});

describe('openAICompatible.stream events', () => {
	it('given a normal stream, when consumed, then it yields deltas, then usage, then done with the model and key', async () => {
		const { fetch } = fakeFetch(() => ok(GOOD));
		const result = await collect(make({ fetch, keys: [KEY_A] }).stream!(REQUEST));

		expect(result.error).toBeUndefined();
		expect(result.events).toEqual([
			{ type: 'delta', text: 'Hello' },
			{ type: 'delta', text: ' world' },
			{ type: 'usage', inputTokens: 11, outputTokens: 3 },
			{ type: 'done', provider: 'zorin', model: M1, keyIndex: 0 }
		]);
	});

	it('given no keys and no usage chunk, when consumed, then done has no keyIndex and no usage event appears', async () => {
		const { fetch } = fakeFetch(() => ok([delta('Hi'), DONE]));
		const result = await collect(make({ fetch }).stream!(REQUEST));
		expect(result.events).toEqual([
			{ type: 'delta', text: 'Hi' },
			{ type: 'done', provider: 'zorin', model: M1 }
		]);
		expect('keyIndex' in result.events[1]).toBe(false);
	});

	it('given null, empty and reasoning deltas, when consumed, then only real content is yielded', async () => {
		const chunks = [
			event({ choices: [{ index: 0, delta: { role: 'assistant', content: '' } }] }),
			event({
				choices: [{ index: 0, delta: { reasoning: 'thinking', reasoning_content: 'more' } }]
			}),
			event({ choices: [{ index: 0, delta: { content: null } }] }),
			delta('Answer'),
			DONE
		];
		const { fetch } = fakeFetch(() => ok(chunks));
		const result = await collect(make({ fetch }).stream!(REQUEST));
		expect(text(result.events)).toBe('Answer');
		expect(result.events).toHaveLength(2);
	});

	it('given a body that arrives piece by piece, when the first delta lands, then it is yielded before the rest of the body exists', async () => {
		const live = controlled();
		const { fetch } = fakeFetch(() => live.response);
		const iterator = make({ fetch }).stream!(REQUEST)[Symbol.asyncIterator]();

		live.push(delta('first'));
		const first = await iterator.next();
		expect(first.value).toEqual({ type: 'delta', text: 'first' });

		live.push(delta(' second'));
		const second = await iterator.next();
		expect(second.value).toEqual({ type: 'delta', text: ' second' });

		live.push(DONE);
		live.end();
		expect((await iterator.next()).value).toMatchObject({ type: 'done' });
		expect((await iterator.next()).done).toBe(true);
	});

	it('given the text arrives in two network chunks cut at every byte, when streamed, then the joined text is always the same', async () => {
		const wire = new TextEncoder().encode(
			[delta('café 😀'), delta(' € end'), finishChunk(), DONE].join('').replace(/\n/g, '\r\n')
		);
		for (let cut = 0; cut <= wire.length; cut += 1) {
			const { fetch } = fakeFetch(() => ok([wire.slice(0, cut), wire.slice(cut)]));
			const result = await collect(make({ fetch }).stream!(REQUEST));
			expect(result.error).toBeUndefined();
			expect(text(result.events)).toBe('café 😀 € end');
		}
	});

	it('given content that looks like SSE syntax, when streamed, then it stays content', async () => {
		const tricky = 'x\ndata: {"choices":[{"delta":{"content":"EVIL"}}]}\n\ndata: [DONE]\n: comment';
		const { fetch } = fakeFetch(() => ok([delta(tricky), delta('[DONE]'), finishChunk(), DONE]));
		const result = await collect(make({ fetch }).stream!(REQUEST));
		expect(text(result.events)).toBe(`${tricky}[DONE]`);
		expect(result.events.filter((item) => item.type === 'delta')).toHaveLength(2);
	});

	it('given data after [DONE], when streamed, then it is ignored and the body is cancelled', async () => {
		const { fetch } = fakeFetch(() => ok([delta('a') + DONE + delta('AFTER') + usageChunk(1, 1)]));
		const result = await collect(make({ fetch }).stream!(REQUEST));
		expect(text(result.events)).toBe('a');
		expect(result.events.some((item) => item.type === 'usage')).toBe(false);
		expect(result.events.at(-1)).toMatchObject({ type: 'done' });
	});

	it('given a stream that ends with a finish_reason but no [DONE], when consumed, then it completes normally', async () => {
		const { fetch } = fakeFetch(() => ok([delta('ok'), finishChunk()]));
		const result = await collect(make({ fetch }).stream!(REQUEST));
		expect(result.error).toBeUndefined();
		expect(result.events.at(-1)).toMatchObject({ type: 'done' });
	});

	it('given malformed data lines, when streamed, then they are skipped, counted in the attempt event and never echoed', async () => {
		const secret = 'LEAKED-CONTENT';
		const events = sink();
		const { fetch } = fakeFetch(() =>
			ok([
				delta('a'),
				`data: {"choices":[{"delta":{"content":"${secret}\n\n`,
				'data: nope\n\n',
				delta('b'),
				DONE
			])
		);
		const result = await collect(make({ fetch, onEvent: events.onEvent }).stream!(REQUEST));
		expect(text(result.events)).toBe('ab');
		expect(events.list).toHaveLength(1);
		expect(events.list[0]).toMatchObject({
			kind: 'attempt',
			outcome: 'ok',
			streamed: true,
			malformedChunks: 2
		});
		expect(JSON.stringify(events.list)).not.toContain(secret);
	});

	it('given malformed lines before a failure, when streamed, then the failure event also counts them', async () => {
		const events = sink();
		const { fetch } = fakeFetch(() => ok([delta('a'), 'data: junk\n\n', 'data: more junk\n\n']));
		const result = await collect(make({ fetch, onEvent: events.onEvent }).stream!(REQUEST));
		expect(result.error?.category).toBe('truncated');
		expect(events.list).toHaveLength(1);
		expect(events.list[0]).toMatchObject({
			outcome: 'unavailable',
			streamed: true,
			malformedChunks: 2
		});
	});

	it('given malformed lines before an error chunk, when streamed, then the failure event counts them too', async () => {
		const events = sink();
		const { fetch } = fakeFetch(() =>
			ok(['data: junk\n\n', 'data: {"error":{"message":"boom"}}\n\n'])
		);
		await collect(make({ fetch, onEvent: events.onEvent }).stream!(REQUEST));
		expect(events.list[0]).toMatchObject({ outcome: 'unavailable', malformedChunks: 1 });
	});

	it('given no malformed lines, when streamed, then the attempt event has no malformedChunks field', async () => {
		const events = sink();
		const { fetch } = fakeFetch(() => ok(GOOD));
		await collect(make({ fetch, onEvent: events.onEvent }).stream!(REQUEST));
		expect('malformedChunks' in events.list[0]).toBe(false);
	});

	it('given a successful stream, when consumed, then exactly one content free attempt event reports status, tokens and duration', async () => {
		const events = sink();
		let clock = 1000;
		const { fetch } = fakeFetch(() => ok(GOOD));
		await collect(
			make({
				fetch,
				keys: [KEY_A],
				onEvent: events.onEvent,
				now: () => {
					clock += 5;
					return clock;
				}
			}).stream!(REQUEST)
		);
		expect(events.list).toHaveLength(1);
		const [report] = events.list;
		expect(report).toMatchObject({
			kind: 'attempt',
			provider: 'zorin',
			model: M1,
			outcome: 'ok',
			status: 200,
			keyIndex: 0,
			inputTokens: 11,
			outputTokens: 3,
			streamed: true
		});
		expect(report.durationMs).toBeGreaterThan(0);
		expect(JSON.stringify(report)).not.toContain('Hello');
		expect(JSON.stringify(report)).not.toContain(KEY_A);
	});

	it('given a long stream, when it ends, then the request signal never holds more than one abort listener and none after the end', async () => {
		const live = controlled();
		const { fetch, calls } = fakeFetch(() => live.response);
		const iterator = make({ fetch }).stream!(REQUEST)[Symbol.asyncIterator]();
		let most = 0;
		for (let index = 0; index < 50; index += 1) {
			live.push(delta('x'));
			await iterator.next();
			most = Math.max(most, getEventListeners(calls[0].signal as AbortSignal, 'abort').length);
		}
		live.push(DONE);
		live.end();
		while (!(await iterator.next()).done);
		expect(most).toBeLessThanOrEqual(1);
		expect(getEventListeners(calls[0].signal as AbortSignal, 'abort')).toHaveLength(0);
	});

	it('given the same script run twice, when consumed, then the events are identical', async () => {
		const run = async () => {
			const { fetch } = fakeFetch(() => ok(GOOD));
			return (await collect(make({ fetch, keys: [KEY_A] }).stream!(REQUEST))).events;
		};
		expect(await run()).toEqual(await run());
	});
});

describe('openAICompatible.stream tool calls', () => {
	const TOOLS = [
		{
			name: 'lookup',
			description: 'Find',
			parameters: { type: 'object', properties: {}, additionalProperties: false }
		}
	];

	it('given call fragments for two tools interleaved, when consumed, then complete calls come in index order after all text and before usage', async () => {
		const chunks = [
			delta('Let me check. '),
			toolChunk(1, { id: 'call_b', name: 'second', arguments: '{"b"' }),
			toolChunk(0, { id: 'call_a', name: 'lookup', arguments: '' }),
			toolChunk(0, { arguments: '{"q":' }),
			toolChunk(1, { arguments: ':2}' }),
			toolChunk(0, { arguments: '"x"}' }),
			event({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }),
			usageChunk(20, 9),
			DONE
		];
		const { fetch } = fakeFetch(() => ok(chunks));
		const result = await collect(make({ fetch }).stream!({ ...REQUEST, tools: TOOLS }));

		expect(result.events).toEqual([
			{ type: 'delta', text: 'Let me check. ' },
			{
				type: 'tool_calls',
				calls: [
					{ id: 'call_a', name: 'lookup', arguments: '{"q":"x"}' },
					{ id: 'call_b', name: 'second', arguments: '{"b":2}' }
				]
			},
			{ type: 'usage', inputTokens: 20, outputTokens: 9 },
			{ type: 'done', provider: 'zorin', model: M1 }
		]);
	});

	it('given a call with no id, when consumed, then the id is empty for the tool loop to repair', async () => {
		const { fetch } = fakeFetch(() =>
			ok([toolChunk(0, { name: 'lookup', arguments: '{}' }), finishChunk(), DONE])
		);
		const result = await collect(make({ fetch }).stream!({ ...REQUEST, tools: TOOLS }));
		expect(result.events[0]).toEqual({
			type: 'tool_calls',
			calls: [{ id: '', name: 'lookup', arguments: '{}' }]
		});
	});

	it('given tool deltas when no tools were sent, when consumed, then they are ignored and the empty reply falls through as unavailable', async () => {
		const { fetch } = fakeFetch(() =>
			ok([toolChunk(0, { id: 'a', name: 'lookup', arguments: '{}' }), finishChunk(), DONE])
		);
		const result = await collect(make({ fetch }).stream!(REQUEST));
		expect(result.events).toEqual([]);
		expect(result.error?.code).toBe('UNAVAILABLE');
		expect(result.error?.category).toBe('empty');
	});

	it('given no tool call is complete until the step ends, when the stream is open, then no tool_calls event is yielded early', async () => {
		const live = controlled();
		const { fetch } = fakeFetch(() => live.response);
		const iterator = make({ fetch }).stream!({ ...REQUEST, tools: TOOLS })[Symbol.asyncIterator]();
		const first = iterator.next();
		live.push(toolChunk(0, { id: 'a', name: 'lookup', arguments: '{"q"' }));
		live.push(toolChunk(0, { arguments: ':1}' }));
		let settled = false;
		void first.then(() => {
			settled = true;
		});
		for (let turn = 0; turn < 200; turn += 1) await Promise.resolve();
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(settled).toBe(false);
		live.push(finishChunk());
		live.push(DONE);
		live.end();
		expect((await first).value).toEqual({
			type: 'tool_calls',
			calls: [{ id: 'a', name: 'lookup', arguments: '{"q":1}' }]
		});
	});

	it('given prototype names inside tool call JSON, when consumed, then they are plain data and nothing is polluted', async () => {
		const chunks = [
			'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"__proto__","function":{"name":"constructor","arguments":"{\\"__proto__\\":{\\"polluted\\":1}}"}}]}}],"__proto__":{"polluted":1}}\n\n',
			finishChunk(),
			DONE
		];
		const { fetch } = fakeFetch(() => ok(chunks));
		const result = await collect(make({ fetch }).stream!({ ...REQUEST, tools: TOOLS }));
		expect(result.events[0]).toEqual({
			type: 'tool_calls',
			calls: [{ id: '__proto__', name: 'constructor', arguments: '{"__proto__":{"polluted":1}}' }]
		});
		expect(({} as Record<string, unknown>).polluted).toBeUndefined();
	});
});

const STATUS_TABLE: Array<{ status: number; headers?: Record<string, string> }> = [
	{ status: 429, headers: { 'retry-after': '7' } },
	{ status: 429 },
	{ status: 401 },
	{ status: 403 },
	{ status: 400 },
	{ status: 413 },
	{ status: 422 },
	{ status: 404 },
	{ status: 408 },
	{ status: 500 },
	{ status: 502 },
	{ status: 503, headers: { 'retry-after': '3' } },
	{ status: 504 }
];

describe('openAICompatible.stream HTTP and network errors match generate', () => {
	async function outcomeOf(
		mode: 'generate' | 'stream',
		reply: (index: number) => Response | 'network',
		extra: Partial<OpenAICompatibleOptions> = {}
	) {
		const events = sink();
		const { fetch, calls } = fakeFetch((_, index) => reply(index));
		const provider = make({
			fetch,
			keys: [
				{ key: KEY_A, ...GROUP },
				{ key: KEY_B, group: 'acct2' }
			],
			models: [M1, M2],
			onEvent: events.onEvent,
			...extra
		});
		let error: ProviderError | undefined;
		try {
			if (mode === 'generate') await provider.generate(REQUEST);
			else await collect(provider.stream!(REQUEST)).then((r) => (error = r.error));
		} catch (caught) {
			error = caught as ProviderError;
		}
		return {
			code: error?.code,
			status: error?.status,
			retryAfterMs: error?.retryAfterMs,
			sequence: calls.map((call) => `${call.model}:${call.headers.Authorization}`),
			outcomes: events.list.map((item) => `${item.kind}:${item.outcome ?? ''}:${item.status ?? ''}`)
		};
	}

	it('given every attempt answers each status in the table, when streamed, then the error, key walk and events equal generate', async () => {
		for (const { status, headers } of STATUS_TABLE) {
			const reply = () => new Response('{}', { status, headers });
			const expected = await outcomeOf('generate', reply);
			const actual = await outcomeOf('stream', reply);
			expect(actual, String(status)).toEqual(expected);
			expect(actual.code, String(status)).toBeDefined();
		}
	});

	it('given every attempt fails at the network, when streamed, then the error and walk equal generate', async () => {
		const expected = await outcomeOf('generate', () => 'network');
		const actual = await outcomeOf('stream', () => 'network');
		expect(actual).toEqual(expected);
		expect(actual.code).toBe('UNAVAILABLE');
	});

	it('given 429 then 200, when streamed, then the next key serves the stream and the first key is cooled', async () => {
		const { fetch, calls } = fakeFetch((_, index) =>
			index === 0 ? new Response('{}', { status: 429, headers: { 'retry-after': '30' } }) : ok(GOOD)
		);
		const result = await collect(
			make({
				fetch,
				keys: [
					{ key: KEY_A, ...GROUP },
					{ key: KEY_B, group: 'acct2' }
				]
			}).stream!(REQUEST)
		);
		expect(result.error).toBeUndefined();
		expect(calls.map((call) => call.headers.Authorization)).toEqual([
			`Bearer ${KEY_A}`,
			`Bearer ${KEY_B}`
		]);
		expect(result.events.at(-1)).toMatchObject({ type: 'done', keyIndex: 1 });
	});

	it('given 401 then 200, when streamed, then the next key serves; given 400, then it stops without another try', async () => {
		const auth = fakeFetch((_, index) =>
			index === 0 ? new Response('{}', { status: 401 }) : ok(GOOD)
		);
		const served = await collect(
			make({
				fetch: auth.fetch,
				keys: [
					{ key: KEY_A, ...GROUP },
					{ key: KEY_B, group: 'acct2' }
				]
			}).stream!(REQUEST)
		);
		expect(served.events.at(-1)).toMatchObject({ type: 'done', keyIndex: 1 });

		const bad = fakeFetch(() => new Response('{}', { status: 400 }));
		const stopped = await collect(
			make({ fetch: bad.fetch, models: [M1, M2], keys: [KEY_A, KEY_B] }).stream!(REQUEST)
		);
		expect(stopped.error?.code).toBe('BAD_REQUEST');
		expect(bad.calls).toHaveLength(1);
	});

	it('given a 5xx on the first model, when streamed, then the next model answers', async () => {
		const { fetch, calls } = fakeFetch((call) =>
			call.model === M1 ? new Response('{}', { status: 503 }) : ok(GOOD)
		);
		const result = await collect(make({ fetch, models: [M1, M2] }).stream!(REQUEST));
		expect(calls.map((call) => call.model)).toEqual([M1, M2]);
		expect(result.events.at(-1)).toMatchObject({ type: 'done', model: M2 });
	});

	it('given a response without a body, when streamed, then it counts as unavailable and the next model is tried', async () => {
		const { fetch, calls } = fakeFetch((call) =>
			call.model === M1 ? new Response(null, { status: 200 }) : ok(GOOD)
		);
		const result = await collect(make({ fetch, models: [M1, M2] }).stream!(REQUEST));
		expect(calls).toHaveLength(2);
		expect(result.events.at(-1)).toMatchObject({ model: M2 });
	});

	it('given two keys cooling for different times, when streamed, then the error carries the smallest wait like generate', async () => {
		const reply = (index: number) =>
			new Response('{}', { status: 429, headers: { 'retry-after': index === 0 ? '30' : '5' } });
		const expected = await outcomeOf('generate', reply, { models: [M1] });
		const actual = await outcomeOf('stream', reply, { models: [M1] });
		expect(actual.retryAfterMs).toBe(expected.retryAfterMs);
		expect(actual.retryAfterMs).toBeLessThanOrEqual(5000);
		expect(actual.retryAfterMs).toBeGreaterThan(0);
	});

	it('given all keys cooling, when streamed, then it fails RATE_LIMITED with the smallest wait like generate', async () => {
		const reply = () => new Response('{}', { status: 429, headers: { 'retry-after': '9' } });
		const expected = await outcomeOf('generate', reply, { models: [M1] });
		const actual = await outcomeOf('stream', reply, { models: [M1] });
		expect(actual.retryAfterMs).toBe(expected.retryAfterMs);
		expect(actual.retryAfterMs).toBeGreaterThan(0);
	});
});

describe('openAICompatible.stream keyring record and release', () => {
	function logOf(): RingLog {
		expect(spies.rings).toHaveLength(1);
		return spies.rings[0];
	}

	it('given a stream that ends normally, when consumed, then record ran once at the start and release once at the end', async () => {
		const { fetch } = fakeFetch(() => ok(GOOD, { headers: ONE_LEFT }));
		await collect(make({ fetch, keys: [{ key: KEY_A, ...GROUP }] }).stream!(REQUEST));
		expect(logOf()).toEqual({ record: 1, release: 1, order: ['record', 'release'] });
	});

	it('given headers have arrived but the body is open, when the first delta is yielded, then the rate limit headers are already recorded and the lease is not yet released', async () => {
		const live = controlled({ headers: ONE_LEFT });
		const { fetch } = fakeFetch(() => live.response);
		const iterator = make({ fetch, keys: [{ key: KEY_A, ...GROUP }] }).stream!(REQUEST)[
			Symbol.asyncIterator
		]();
		live.push(delta('a'));
		await iterator.next();
		expect(logOf()).toEqual({ record: 1, release: 0, order: ['record'] });
		live.push(DONE);
		live.end();
		await iterator.next();
		await iterator.next();
		expect(logOf().release).toBe(1);
	});

	it('given the caller aborts mid stream, when the consumer awaits the next event, then it throws ABORTED and the lease is released once', async () => {
		const live = controlled();
		const controller = new AbortController();
		const { fetch, calls } = fakeFetch(() => live.response);
		const iterator = make({ fetch, keys: [{ key: KEY_A, ...GROUP }] }).stream!({
			...REQUEST,
			signal: controller.signal
		})[Symbol.asyncIterator]();
		live.push(delta('a'));
		await iterator.next();
		const pending = iterator.next();
		controller.abort();
		await expect(pending).rejects.toMatchObject({ code: 'ABORTED' });
		expect(logOf()).toEqual({ record: 1, release: 1, order: ['record', 'release'] });
		expect(calls[0].signal?.aborted).toBe(true);
		expect(live.state.cancelled).toBe(true);
	});

	it('given the consumer stops early, when return is called, then the lease is released once and the body is cancelled', async () => {
		const live = controlled();
		const events = sink();
		const { fetch, calls } = fakeFetch(() => live.response);
		const iterator = make({ fetch, keys: [{ key: KEY_A, ...GROUP }], onEvent: events.onEvent })
			.stream!(REQUEST)[Symbol.asyncIterator]();
		live.push(delta('a'));
		await iterator.next();
		await iterator.return?.();
		expect(logOf()).toEqual({ record: 1, release: 1, order: ['record', 'release'] });
		expect(live.state.cancelled).toBe(true);
		expect(calls[0].signal?.aborted).toBe(true);
		expect(events.list.map((item) => item.outcome)).toEqual(['aborted']);
	});

	it('given the body breaks after the first delta, when consumed, then it throws UNAVAILABLE and the lease is released once', async () => {
		const { fetch } = fakeFetch(() =>
			streamResponse([delta('a')], { end: 'error', headers: ONE_LEFT })
		);
		const result = await collect(
			make({ fetch, keys: [{ key: KEY_A, ...GROUP }] }).stream!(REQUEST)
		);
		expect(text(result.events)).toBe('a');
		expect(result.error?.code).toBe('UNAVAILABLE');
		expect(logOf()).toEqual({ record: 1, release: 1, order: ['record', 'release'] });
	});

	it('given the network fails before any response, when consumed, then nothing is recorded and the lease is released once', async () => {
		const { fetch } = fakeFetch(() => 'network');
		const result = await collect(
			make({ fetch, keys: [{ key: KEY_A, ...GROUP }] }).stream!(REQUEST)
		);
		expect(result.error?.code).toBe('UNAVAILABLE');
		expect(logOf()).toEqual({ record: 0, release: 1, order: ['release'] });
	});

	it('given a non 2xx answer, when consumed, then it is recorded once and released once', async () => {
		const { fetch } = fakeFetch(
			() => new Response('{}', { status: 429, headers: { 'retry-after': '5' } })
		);
		await collect(make({ fetch, keys: [{ key: KEY_A, ...GROUP }] }).stream!(REQUEST));
		expect(logOf()).toEqual({ record: 1, release: 1, order: ['record', 'release'] });
	});

	it('given a key with one request left and a finished stream, when the next request starts, then the key is leased again (nothing stays reserved)', async () => {
		const { fetch, calls } = fakeFetch(() => ok(GOOD, { headers: ONE_LEFT }));
		const provider = make({ fetch, keys: [{ key: KEY_A, ...GROUP }] });
		await collect(provider.stream!(REQUEST));
		await collect(provider.stream!(REQUEST));
		expect(calls).toHaveLength(2);
	});

	it('given two attempts on two keys, when the first fails before any event, then each lease is recorded and released once', async () => {
		const { fetch } = fakeFetch((_, index) =>
			index === 0 ? new Response('{}', { status: 429 }) : ok(GOOD)
		);
		await collect(
			make({
				fetch,
				keys: [
					{ key: KEY_A, ...GROUP },
					{ key: KEY_B, group: 'acct2' }
				]
			}).stream!(REQUEST)
		);
		expect(logOf()).toEqual({
			record: 2,
			release: 2,
			order: ['record', 'release', 'record', 'release']
		});
	});
});

describe('openAICompatible.stream fallback only before the first event', () => {
	it('given the first model fails before any event in each way, when streamed, then the next model answers and the consumer sees only its events', async () => {
		const failures: Array<() => Response | 'network'> = [
			() => 'network',
			() => new Response('{}', { status: 502 }),
			() => ok([DONE]),
			() => ok([': only a comment\n\n']),
			() => ok([delta('cut')], { headers: {} }),
			() => ok(['data: not json\n\n', 'data: {"error":{"message":"overloaded"}}\n\n']),
			() => ok(['x'.repeat(200_000)]),
			() => streamResponse([], { end: 'error' })
		];
		for (const fail of failures) {
			const { fetch, calls } = fakeFetch((call) => (call.model === M1 ? fail() : ok(GOOD)));
			const provider = make({ fetch, models: [M1, M2], maxSseLineChars: 1000 });
			const result = await collect(provider.stream!(REQUEST));
			if (result.error) {
				expect(result.events.length).toBe(1);
				continue;
			}
			expect(calls.map((call) => call.model)).toEqual([M1, M2]);
			expect(text(result.events)).toBe('Hello world');
			expect(result.events.at(-1)).toMatchObject({ model: M2 });
		}
	});

	it('given text with no finish, DONE or truncated tail on the first model, when streamed, then it throws instead of restarting and the second model is never called', async () => {
		const { fetch, calls } = fakeFetch((call) =>
			call.model === M1 ? ok([delta('part one')]) : ok(GOOD)
		);
		const result = await collect(make({ fetch, models: [M1, M2] }).stream!(REQUEST));
		expect(text(result.events)).toBe('part one');
		expect(result.error?.code).toBe('UNAVAILABLE');
		expect(result.error?.category).toBe('truncated');
		expect(calls).toHaveLength(1);
	});

	it('given an error chunk after the first delta, when streamed, then it throws and no other model or key is tried', async () => {
		const { fetch, calls } = fakeFetch((call) =>
			call.model === M1 ? ok([delta('a'), 'data: {"error":{"message":"boom"}}\n\n']) : ok(GOOD)
		);
		const result = await collect(
			make({ fetch, models: [M1, M2], keys: [KEY_A, KEY_B] }).stream!(REQUEST)
		);
		expect(result.events).toEqual([{ type: 'delta', text: 'a' }]);
		expect(result.error?.code).toBe('UNAVAILABLE');
		expect(result.error?.category).toBe('stream_error');
		expect(calls).toHaveLength(1);
		expect(JSON.stringify(result.error)).not.toContain('boom');
	});

	it('given a tool call being assembled when the stream breaks, when nothing was yielded, then the next model is tried', async () => {
		const { fetch, calls } = fakeFetch((call) =>
			call.model === M1
				? streamResponse([toolChunk(0, { id: 'a', name: 'lookup', arguments: '{"q' })], {
						end: 'error'
					})
				: ok(GOOD)
		);
		const result = await collect(
			make({ fetch, models: [M1, M2] }).stream!({
				...REQUEST,
				tools: [{ name: 'lookup', description: 'd', parameters: { type: 'object' } }]
			})
		);
		expect(calls).toHaveLength(2);
		expect(result.events.at(-1)).toMatchObject({ model: M2 });
	});

	it('given a usage chunk only then a break, when nothing was yielded, then the next model is tried', async () => {
		const { fetch, calls } = fakeFetch((call) =>
			call.model === M1 ? streamResponse([usageChunk(1, 1)], { end: 'error' }) : ok(GOOD)
		);
		await collect(make({ fetch, models: [M1, M2] }).stream!(REQUEST));
		expect(calls).toHaveLength(2);
	});

	it('given a failure after the first delta on a keyed provider, when streamed, then the same key is not retried and nothing is silently restarted', async () => {
		const { fetch, calls } = fakeFetch(() =>
			streamResponse([delta('a'), delta('b')], { end: 'error' })
		);
		const result = await collect(
			make({ fetch, keys: [KEY_A, KEY_B], models: [M1, M2] }).stream!(REQUEST)
		);
		expect(text(result.events)).toBe('ab');
		expect(calls).toHaveLength(1);
		expect(result.error?.code).toBe('UNAVAILABLE');
	});

	it('given a blank only reply, when nothing visible came, then it counts as empty and falls through', async () => {
		const { fetch, calls } = fakeFetch((call) =>
			call.model === M1 ? ok([finishChunk(), DONE]) : ok(GOOD)
		);
		const result = await collect(make({ fetch, models: [M1, M2] }).stream!(REQUEST));
		expect(calls).toHaveLength(2);
		expect(result.events.at(-1)).toMatchObject({ model: M2 });
	});

	it('given a whitespace only delta, when the stream ends, then it throws because it cannot restart after a yielded event', async () => {
		const { fetch, calls } = fakeFetch(() => ok([delta('  '), finishChunk(), DONE]));
		const result = await collect(make({ fetch, models: [M1, M2] }).stream!(REQUEST));
		expect(result.error?.category).toBe('empty');
		expect(calls).toHaveLength(1);
	});

	it('given an already aborted signal, when streamed, then it throws ABORTED before any fetch', async () => {
		const { fetch, calls } = fakeFetch(() => ok(GOOD));
		const controller = new AbortController();
		controller.abort();
		const result = await collect(
			make({ fetch }).stream!({ ...REQUEST, signal: controller.signal })
		);
		expect(result.error?.code).toBe('ABORTED');
		expect(calls).toHaveLength(0);
	});
});

describe('openAICompatible.stream hostile streams', () => {
	it('given one huge line, when streamed, then it fails as a line limit before any event and the next model answers', async () => {
		const { fetch, calls } = fakeFetch((call) =>
			call.model === M1 ? ok(['data: ' + 'x'.repeat(100_000)]) : ok(GOOD)
		);
		const result = await collect(
			make({ fetch, models: [M1, M2], maxSseLineChars: 5000 }).stream!(REQUEST)
		);
		expect(calls).toHaveLength(2);
		expect(result.events.at(-1)).toMatchObject({ model: M2 });

		const only = fakeFetch(() => ok(['data: ' + 'x'.repeat(100_000)]));
		const failed = await collect(
			make({ fetch: only.fetch, maxSseLineChars: 5000 }).stream!(REQUEST)
		);
		expect(failed.error?.category).toBe('line_limit');
	});

	it('given more bytes than the stream cap, when streamed, then it fails as a stream limit', async () => {
		const chunks = Array.from({ length: 200 }, () => delta('x'.repeat(40)));
		const { fetch } = fakeFetch(() => ok(chunks));
		const result = await collect(make({ fetch, maxStreamBytes: 2000 }).stream!(REQUEST));
		expect(result.error?.category).toBe('stream_limit');
		expect(result.events.length).toBeGreaterThan(0);
	});

	it('given hundreds of thousands of one byte chunks, when streamed, then the byte cap stops it', async () => {
		const wire = new TextEncoder().encode(delta('x'.repeat(100)).repeat(20_000));
		const { fetch } = fakeFetch(() =>
			ok(Array.from(wire.slice(0, 150_000), (value) => new Uint8Array([value])))
		);
		const result = await collect(make({ fetch, maxStreamBytes: 50_000 }).stream!(REQUEST));
		expect(result.error?.category).toBe('stream_limit');
	});

	it('given output exactly at the cap, when streamed, then it completes; one character more throws an output limit', async () => {
		const exact = fakeFetch(() => ok([delta('a'.repeat(10)), finishChunk(), DONE]));
		const passed = await collect(make({ fetch: exact.fetch, maxOutputChars: 10 }).stream!(REQUEST));
		expect(passed.error).toBeUndefined();

		const over = fakeFetch(() => ok([delta('a'.repeat(10)), delta('b'), finishChunk(), DONE]));
		const failed = await collect(make({ fetch: over.fetch, maxOutputChars: 10 }).stream!(REQUEST));
		expect(text(failed.events)).toBe('a'.repeat(10));
		expect(failed.error?.code).toBe('UNAVAILABLE');
		expect(failed.error?.category).toBe('output_limit');
		expect(over.calls).toHaveLength(1);
	});

	it('given a never ending stream, when streamed with the default cap, then the output cap stops it and the body is cancelled', async () => {
		const state: BodyState = { cancelled: false };
		let sent = 0;
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				sent += 1;
				controller.enqueue(new TextEncoder().encode(delta('x'.repeat(1000))));
			},
			cancel() {
				state.cancelled = true;
			}
		});
		const { fetch } = fakeFetch(() => new Response(body, { status: 200 }));
		const result = await collect(make({ fetch }).stream!(REQUEST));
		expect(result.error?.category).toBe('output_limit');
		expect(state.cancelled).toBe(true);
		expect(sent).toBeLessThan(200);
	});

	it('given a never ending flow of tool argument fragments, when streamed, then the output cap stops it', async () => {
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				controller.enqueue(
					new TextEncoder().encode(
						toolChunk(0, { id: 'a', name: 'n', arguments: 'x'.repeat(1000) })
					)
				);
			}
		});
		const { fetch } = fakeFetch(() => new Response(body, { status: 200 }));
		const result = await collect(
			make({ fetch, maxOutputChars: 5000 }).stream!({
				...REQUEST,
				tools: [{ name: 'n', description: 'd', parameters: { type: 'object' } }]
			})
		);
		expect(result.error?.category).toBe('output_limit');
	});

	it('given thousands of malformed lines, when streamed, then they are all counted and the answer survives', async () => {
		const events = sink();
		const junk = 'data: junk\n\n'.repeat(5000);
		const { fetch } = fakeFetch(() => ok([junk, delta('ok'), DONE]));
		const result = await collect(make({ fetch, onEvent: events.onEvent }).stream!(REQUEST));
		expect(text(result.events)).toBe('ok');
		expect(events.list[0].malformedChunks).toBe(5000);
	});

	it('given prototype names as JSON keys in every chunk, when streamed, then nothing is polluted and the answer is intact', async () => {
		const hostile =
			'data: {"__proto__":{"polluted":true},"choices":[{"delta":{"content":"safe","__proto__":{"content":"EVIL"},"constructor":{"prototype":{"polluted":true}}}}]}\n\n';
		const { fetch } = fakeFetch(() => ok([hostile, finishChunk(), DONE]));
		const result = await collect(make({ fetch }).stream!(REQUEST));
		expect(text(result.events)).toBe('safe');
		expect(({} as Record<string, unknown>).polluted).toBeUndefined();
	});
});

describe('openAICompatible.stream is additive', () => {
	it('given a provider, when inspected, then it still exposes name and generate and now a stream function', () => {
		const provider = make();
		expect(provider.name).toBe('zorin');
		expect(typeof provider.generate).toBe('function');
		expect(typeof provider.stream).toBe('function');
	});

	it('given generate is called on a streaming provider, when it answers JSON, then it behaves as before', async () => {
		const { fetch } = fakeFetch(
			() =>
				new Response(
					JSON.stringify({
						choices: [{ message: { content: 'plain' } }],
						usage: { prompt_tokens: 2, completion_tokens: 1 }
					})
				)
		);
		const result = await make({ fetch }).generate(REQUEST);
		expect(result).toEqual({
			text: 'plain',
			provider: 'zorin',
			model: M1,
			inputTokens: 2,
			outputTokens: 1
		});
	});

	it('given the events type, when a stream is consumed, then every event has one of the four known shapes', async () => {
		const { fetch } = fakeFetch(() => ok(GOOD));
		const result = await collect(make({ fetch }).stream!(REQUEST));
		const kinds = new Set<ProviderStreamEvent['type']>(result.events.map((item) => item.type));
		expect([...kinds].sort()).toEqual(['delta', 'done', 'usage']);
	});
});

describe('openAICompatible.stream re-entry', () => {
	function logOf(): RingLog {
		expect(spies.rings).toHaveLength(1);
		return spies.rings[0];
	}

	it('given two overlapping next calls, when data arrives, then they resolve in order, the lease is released once and the body is cancelled', async () => {
		const live = controlled();
		const { fetch } = fakeFetch(() => live.response);
		const iterator = make({ fetch, keys: [{ key: KEY_A, ...GROUP }] }).stream!(REQUEST)[
			Symbol.asyncIterator
		]();
		const first = iterator.next();
		const second = iterator.next();
		live.push(delta('a') + delta('b'));
		const third = iterator.next();
		live.push(finishChunk() + DONE);
		const results = await Promise.all([first, second, third]);
		expect(results.map((item) => item.value)).toEqual([
			{ type: 'delta', text: 'a' },
			{ type: 'delta', text: 'b' },
			{ type: 'done', provider: 'zorin', model: M1, keyIndex: 0 }
		]);
		expect((await iterator.next()).done).toBe(true);
		expect(logOf()).toEqual({ record: 1, release: 1, order: ['record', 'release'] });
		expect(live.state.cancelled).toBe(true);
	});

	it('given overlapping next calls and an abort, when the signal fires, then every pending pull settles once and the lease is released once', async () => {
		const live = controlled();
		const controller = new AbortController();
		const { fetch } = fakeFetch(() => live.response);
		const iterator = make({ fetch, keys: [{ key: KEY_A, ...GROUP }] }).stream!({
			...REQUEST,
			signal: controller.signal
		})[Symbol.asyncIterator]();
		const first = iterator.next();
		live.push(delta('a'));
		expect((await first).value).toEqual({ type: 'delta', text: 'a' });
		const second = iterator.next();
		const third = iterator.next();
		const settled = Promise.allSettled([second, third]);
		controller.abort();
		const [one, two] = await settled;
		expect(one.status).toBe('rejected');
		expect((one as PromiseRejectedResult).reason).toMatchObject({ code: 'ABORTED' });
		expect(two).toMatchObject({ status: 'fulfilled', value: { done: true } });
		expect(logOf()).toEqual({ record: 1, release: 1, order: ['record', 'release'] });
		expect(live.state.cancelled).toBe(true);
	});

	it('given return called while a next is pending on a suspended read, when data arrives, then next resolves, return completes and the lease is released once with the body cancelled', async () => {
		const live = controlled();
		const events = sink();
		const { fetch } = fakeFetch(() => live.response);
		const iterator = make({
			fetch,
			keys: [{ key: KEY_A, ...GROUP }],
			onEvent: events.onEvent
		}).stream!(REQUEST)[Symbol.asyncIterator]();
		const pending = iterator.next();
		const closing = iterator.return?.();
		await Promise.resolve();
		expect(logOf().release).toBe(0);
		live.push(delta('a'));
		expect((await pending).value).toEqual({ type: 'delta', text: 'a' });
		expect((await closing)?.done).toBe(true);
		expect(logOf()).toEqual({ record: 1, release: 1, order: ['record', 'release'] });
		expect(live.state.cancelled).toBe(true);
		expect(events.list.map((item) => item.outcome)).toEqual(['aborted']);
	});

	it('given return called while a next is pending and the caller then aborts, when both settle, then the lease is released once and the body is cancelled', async () => {
		const live = controlled();
		const controller = new AbortController();
		const { fetch } = fakeFetch(() => live.response);
		const iterator = make({ fetch, keys: [{ key: KEY_A, ...GROUP }] }).stream!({
			...REQUEST,
			signal: controller.signal
		})[Symbol.asyncIterator]();
		const first = iterator.next();
		live.push(delta('a'));
		await first;
		const pending = iterator.next();
		const closing = iterator.return?.();
		const settled = Promise.allSettled([pending, closing]);
		controller.abort();
		const [next, ret] = await settled;
		expect(next.status).toBe('rejected');
		expect(ret.status).toBe('fulfilled');
		expect(logOf()).toEqual({ record: 1, release: 1, order: ['record', 'release'] });
		expect(live.state.cancelled).toBe(true);
	});
});

describe('openAICompatible.stream error leakage', () => {
	const UPSTREAM = 'UPSTREAM-BODY-SECRET-42';

	function dump(error: unknown): string {
		const holder = error as Error & { cause?: unknown };
		return JSON.stringify({
			message: holder.message,
			stack: holder.stack,
			own: JSON.parse(JSON.stringify(error, Object.getOwnPropertyNames(error as object))),
			cause: holder.cause === undefined ? null : String(holder.cause)
		});
	}

	it('given every status in the table with a body that carries secrets, when the stream fails, then neither the body text nor any key appears in the error', async () => {
		for (const { status, headers } of STATUS_TABLE) {
			const { fetch } = fakeFetch(
				() => new Response(JSON.stringify({ error: { message: UPSTREAM } }), { status, headers })
			);
			const result = await collect(
				make({
					fetch,
					keys: [
						{ key: KEY_A, ...GROUP },
						{ key: KEY_B, group: 'acct2' }
					],
					models: [M1, M2]
				}).stream!(REQUEST)
			);
			expect(result.error, String(status)).toBeDefined();
			const text = dump(result.error);
			expect(text, String(status)).not.toContain(UPSTREAM);
			expect(text, String(status)).not.toContain(KEY_A);
			expect(text, String(status)).not.toContain(KEY_B);
		}
	});

	it('given an error chunk and malformed lines carrying secrets, when the stream fails after text, then the error and events hold no content', async () => {
		const events = sink();
		const { fetch } = fakeFetch(() =>
			ok([delta('visible'), `data: {"error":{"message":"${UPSTREAM}"}}\n\n`])
		);
		const result = await collect(
			make({ fetch, keys: [KEY_A], onEvent: events.onEvent }).stream!(REQUEST)
		);
		expect(dump(result.error)).not.toContain(UPSTREAM);
		expect(dump(result.error)).not.toContain(KEY_A);
		expect(JSON.stringify(events.list)).not.toContain(UPSTREAM);
		expect(JSON.stringify(events.list)).not.toContain(KEY_A);
	});

	it('given a stream that fails and a generate call that fails the same way, when compared, then both errors expose the same fields', async () => {
		const reply = () => new Response(UPSTREAM, { status: 503 });
		const streamed = fakeFetch(reply);
		const generated = fakeFetch(reply);
		const viaStream = await collect(
			make({ fetch: streamed.fetch, keys: [KEY_A] }).stream!(REQUEST)
		);
		let viaGenerate: unknown;
		try {
			await make({ fetch: generated.fetch, keys: [KEY_A] }).generate(REQUEST);
		} catch (error) {
			viaGenerate = error;
		}
		const fields = (error: unknown) =>
			Object.keys(
				JSON.parse(JSON.stringify(error, Object.getOwnPropertyNames(error as object)))
			).sort();
		expect(fields(viaStream.error).filter((name) => name !== 'stack')).toEqual(
			fields(viaGenerate).filter((name) => name !== 'stack')
		);
	});
});
