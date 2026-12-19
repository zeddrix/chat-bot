import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatContext } from '../../../lib/core/types.js';
import { chainProviders } from '../../../lib/providers/chain.js';
import { generateWithProviderStream } from '../../../lib/providers/generate.js';
import { ProviderError } from '../../../lib/providers/errors.js';
import type {
	ChatProvider,
	ProviderRequest,
	ProviderResult,
	ProviderStreamEvent
} from '../../../lib/providers/types.js';
import type { ProviderStreamEvent as ServerStreamEvent } from '../../../lib/server.js';
import { TOOL_SYSTEM_RULES } from '../../../lib/tools/constants.js';
import {
	createToolSession,
	executeToolLoop,
	resolveToolOptions,
	type ToolCallOutcome,
	type ToolSession
} from '../../../lib/tools/engine.js';
import { compileTools } from '../../../lib/tools/registry.js';
import { executeToolStream } from '../../../lib/tools/stream-loop.js';
import { ToolLoopError } from '../../../lib/tools/errors.js';
import { withTools } from '../../../lib/tools/with-tools.js';
import type { ChatTool, ToolContext, ToolEvent } from '../../../lib/tools/types.js';
import { controlledStream } from '../providers/anthropic-stream-harness.js';

const CTX: ChatContext = { userId: 'user-1' };
const REQUEST: ProviderRequest = {
	system: 'Base system.',
	messages: [{ role: 'user', content: 'Which song is number 7?' }]
};

type Item = ProviderStreamEvent | Error;

function said(
	parts: string[],
	extra: { input?: number; output?: number; model?: string; keyIndex?: number } = {}
): Item[] {
	return [
		...parts.map((text): Item => ({ type: 'delta', text })),
		...(extra.input !== undefined || extra.output !== undefined
			? [
					{
						type: 'usage' as const,
						...(extra.input !== undefined ? { inputTokens: extra.input } : {}),
						...(extra.output !== undefined ? { outputTokens: extra.output } : {})
					}
				]
			: []),
		{
			type: 'done',
			provider: 'fake',
			model: extra.model ?? 'fake-model',
			...(extra.keyIndex !== undefined ? { keyIndex: extra.keyIndex } : {})
		}
	];
}

function calling(
	calls: Array<[string, string, string]>,
	extra: { preamble?: string[]; input?: number; output?: number } = {}
): Item[] {
	return [
		...(extra.preamble ?? []).map((text): Item => ({ type: 'delta', text })),
		{
			type: 'tool_calls',
			calls: calls.map(([id, name, args]) => ({ id, name, arguments: args }))
		},
		...(extra.input !== undefined || extra.output !== undefined
			? [
					{
						type: 'usage' as const,
						...(extra.input !== undefined ? { inputTokens: extra.input } : {}),
						...(extra.output !== undefined ? { outputTokens: extra.output } : {})
					}
				]
			: []),
		{ type: 'done', provider: 'fake', model: 'fake-model' }
	];
}

function snapshot(request: ProviderRequest): unknown {
	return JSON.parse(JSON.stringify({ ...request, signal: undefined }));
}

function streaming(steps: ReadonlyArray<ReadonlyArray<Item>>, log: string[] = []) {
	const requests: ProviderRequest[] = [];
	const snapshots: unknown[] = [];
	const closes: number[] = [];
	let started = 0;
	const stream = vi.fn((request: ProviderRequest) => {
		const index = started;
		started += 1;
		requests.push(request);
		snapshots.push(snapshot(request));
		log.push(`stream:${index + 1}`);
		const script = steps[index];
		return (async function* (): AsyncGenerator<ProviderStreamEvent, void, undefined> {
			try {
				if (!script) throw new Error('script exhausted');
				for (const item of script) {
					if (item instanceof Error) throw item;
					yield item;
				}
			} finally {
				closes[index] = (closes[index] ?? 0) + 1;
			}
		})();
	});
	const provider: ChatProvider = {
		name: 'fake',
		generate: vi.fn(async () => {
			throw new Error('generate must not be used');
		}),
		stream
	};
	return { provider, requests, snapshots, closes, stream };
}

function resultEvents(result: ProviderResult): Item[] {
	return [
		...(result.text !== '' ? [{ type: 'delta' as const, text: result.text }] : []),
		...(result.toolCalls && result.toolCalls.length > 0
			? [{ type: 'tool_calls' as const, calls: result.toolCalls }]
			: []),
		...(result.inputTokens !== undefined || result.outputTokens !== undefined
			? [
					{
						type: 'usage' as const,
						...(result.inputTokens !== undefined ? { inputTokens: result.inputTokens } : {}),
						...(result.outputTokens !== undefined ? { outputTokens: result.outputTokens } : {})
					}
				]
			: []),
		{
			type: 'done',
			provider: result.provider,
			model: result.model,
			...(result.keyIndex !== undefined ? { keyIndex: result.keyIndex } : {})
		}
	];
}

type Execute = (args: Record<string, unknown>, context: ToolContext) => unknown;

function songTool(execute?: Execute, extra: Partial<ChatTool> = {}) {
	const run = vi.fn<Execute>(
		execute ??
			(async (args) => ({ matches: [{ num: 7, title: 'Song seven' }], query: String(args.query) }))
	);
	const tool: ChatTool = {
		name: 'find_song',
		description: 'Look up a song by title or number.',
		readOnly: true,
		inputSchema: {
			type: 'object',
			properties: {
				query: { type: 'string', maxLength: 100 },
				limit: { type: 'integer', minimum: 1, maximum: 5 }
			},
			required: ['query']
		},
		execute: run,
		...extra
	};
	return { tool, run };
}

function sink() {
	const list: ToolEvent[] = [];
	return { list, onEvent: (event: ToolEvent) => void list.push(event) };
}

async function drain(iterable: AsyncIterable<ProviderStreamEvent>) {
	const events: ProviderStreamEvent[] = [];
	let error: unknown;
	try {
		for await (const item of iterable) events.push(item);
	} catch (caught) {
		error = caught;
	}
	return { events, error };
}

function textOf(events: ReadonlyArray<ProviderStreamEvent>): string {
	return events.flatMap((item) => (item.type === 'delta' ? [item.text] : [])).join('');
}

function doneOf(events: ReadonlyArray<ProviderStreamEvent>) {
	return events.find((item) => item.type === 'done');
}

afterEach(() => {
	vi.useRealTimers();
});

describe('withTools stream shape', () => {
	it('given tools, when wrapped, then the provider streams even when the inner provider only generates, and no tools means the same provider back', () => {
		const inner: ChatProvider = { name: 'plain', generate: vi.fn() };
		const wrapped = withTools(inner, [songTool().tool]);

		expect(typeof wrapped.stream).toBe('function');
		expect(typeof wrapped.forContext).toBe('function');
		expect(wrapped.name).toBe('plain');
		expect(withTools(inner)).toBe(inner);
		expect(withTools(inner, [])).toBe(inner);
		expect('stream' in withTools(inner, [])).toBe(false);
	});

	it('given the stream event union, when every member is handled, then done carries an optional requests count in the public type from the server entry', () => {
		function label(event: ServerStreamEvent): string {
			switch (event.type) {
				case 'delta':
					return event.text;
				case 'tool_calls':
					return String(event.calls.length);
				case 'usage':
					return String(event.inputTokens ?? event.outputTokens ?? 0);
				case 'done':
					return `${event.provider}:${event.model}:${event.requests ?? 1}`;
			}
		}

		expect(label({ type: 'done', provider: 'p', model: 'm', requests: 3 })).toBe('p:m:3');
		expect(label({ type: 'done', provider: 'p', model: 'm' })).toBe('p:m:1');
	});
});

describe('withTools stream single step', () => {
	it('given a model that answers at once, when streamed, then the chunks are replayed after the step, usage and done follow and the request is the tool wire', async () => {
		const { provider, snapshots, stream } = streaming([
			said(['Song 7 ', 'is Song seven.'], { input: 30, output: 6, keyIndex: 2 })
		]);
		const events = sink();
		const wrapped = withTools(provider, [songTool().tool], {
			onEvent: events.onEvent,
			now: () => 0
		});
		const result = await drain(wrapped.stream!(REQUEST));

		expect(result.error).toBeUndefined();
		expect(result.events).toEqual([
			{ type: 'delta', text: 'Song 7 ' },
			{ type: 'delta', text: 'is Song seven.' },
			{ type: 'usage', inputTokens: 30, outputTokens: 6 },
			{ type: 'done', provider: 'fake', model: 'fake-model', keyIndex: 2, requests: 1 }
		]);
		expect(stream).toHaveBeenCalledTimes(1);
		expect(events.list).toEqual([{ kind: 'step', step: 1, durationMs: 0, calls: 0, final: false }]);
		expect((snapshots[0] as { system: string }).system).toBe(
			`Base system.\n\n${TOOL_SYSTEM_RULES}`
		);
		expect((snapshots[0] as { tools: unknown[] }).tools).toHaveLength(1);
		expect(snapshots[0]).not.toHaveProperty('toolChoice');
		expect(snapshots[0]).not.toHaveProperty('toolRounds');
	});

	it('given a step that reports nothing at all, when streamed, then done is the only event and requests is one', async () => {
		const { provider } = streaming([[{ type: 'done', provider: 'fake', model: 'fake-model' }]]);
		const result = await drain(withTools(provider, [songTool().tool]).stream!(REQUEST));

		expect(result.events).toEqual([
			{ type: 'done', provider: 'fake', model: 'fake-model', requests: 1 }
		]);
	});

	it('given a provider with no stream method, when streamed, then every step falls back to generate and the answer arrives after the last step', async () => {
		const queue: ProviderResult[] = [
			{
				text: 'Let me look.',
				provider: 'plain',
				model: 'm',
				toolCalls: [{ id: 'c1', name: 'find_song', arguments: '{"query":"seven"}' }],
				inputTokens: 10,
				outputTokens: 2
			},
			{
				text: 'Song 7 is Song seven.',
				provider: 'plain',
				model: 'm',
				inputTokens: 20,
				outputTokens: 5
			}
		];
		const plain: ChatProvider = { name: 'plain', generate: vi.fn(async () => queue.shift()!) };
		const result = await drain(withTools(plain, [songTool().tool]).stream!(REQUEST));

		expect(plain.generate).toHaveBeenCalledTimes(2);
		expect(result.events).toEqual([
			{ type: 'delta', text: 'Song 7 is Song seven.' },
			{ type: 'usage', inputTokens: 30, outputTokens: 7 },
			{ type: 'done', provider: 'plain', model: 'm', requests: 2 }
		]);
	});
});

describe('withTools stream tool rounds', () => {
	it('given a preamble before a tool call, when streamed, then the preamble never reaches the consumer and the round carries it to the next step', async () => {
		const { provider, snapshots } = streaming([
			calling([['c1', 'find_song', '{"query":"seven"}']], {
				preamble: ['Let me ', 'check that.'],
				input: 40,
				output: 5
			}),
			said(['Song 7 ', 'is Song seven.'], { input: 80, output: 9 })
		]);
		const { tool, run } = songTool();
		const result = await drain(withTools(provider, [tool], { ctx: CTX }).stream!(REQUEST));

		expect(result.events).toEqual([
			{ type: 'delta', text: 'Song 7 ' },
			{ type: 'delta', text: 'is Song seven.' },
			{ type: 'usage', inputTokens: 120, outputTokens: 14 },
			{ type: 'done', provider: 'fake', model: 'fake-model', requests: 2 }
		]);
		expect(JSON.stringify(result.events)).not.toContain('Let me');
		expect(run).toHaveBeenCalledTimes(1);
		expect(run.mock.calls[0]?.[0]).toStrictEqual({ query: 'seven' });
		expect(run.mock.calls[0]?.[1].ctx).toBe(CTX);
		const rounds = (snapshots[1] as { toolRounds: Array<{ text: string }> }).toolRounds;
		expect(rounds).toHaveLength(1);
		expect(rounds[0].text).toBe('Let me check that.');
	});

	it('given a tool call, when streamed, then the tool event is reported through onEvent before the next model step is requested and before any answer text', async () => {
		const log: string[] = [];
		const { provider } = streaming(
			[calling([['c1', 'find_song', '{"query":"seven"}']]), said(['Answer.'])],
			log
		);
		const wrapped = withTools(provider, [songTool().tool], {
			onEvent: (event) => void log.push(`${event.kind}:${event.tool ?? ''}:${event.ok ?? ''}`)
		});
		for await (const item of wrapped.stream!(REQUEST)) log.push(`event:${item.type}`);

		expect(log).toEqual([
			'stream:1',
			'step::',
			'tool:find_song:true',
			'stream:2',
			'step::',
			'event:delta',
			'event:done'
		]);
	});

	it('given the final step is still streaming, when its chunks arrive, then nothing is released until the step ends', async () => {
		const first = calling([['c1', 'find_song', '{"query":"seven"}']]);
		const live = controlledStream([], { end: 'stall' });
		const streams = [first, live];
		let index = 0;
		const provider: ChatProvider = {
			name: 'fake',
			generate: vi.fn(),
			stream: (request) => {
				const current = streams[index];
				index += 1;
				if (Array.isArray(current)) {
					return (async function* () {
						yield* current as ProviderStreamEvent[];
					})();
				}
				live.attach(request.signal);
				return live as AsyncIterable<ProviderStreamEvent>;
			}
		};
		const reported = sink();
		const iterator = withTools(provider, [songTool().tool], { onEvent: reported.onEvent }).stream!(
			REQUEST
		)[Symbol.asyncIterator]();
		let released = false;
		const pending = iterator.next().then((result) => {
			released = true;
			return result;
		});
		live.push({ type: 'delta', text: 'Part one. ' });
		live.push({ type: 'delta', text: 'Part two.' });
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(released).toBe(false);
		expect(reported.list.some((event) => event.kind === 'tool' && event.ok === true)).toBe(true);
		live.push({ type: 'done', provider: 'fake', model: 'fake-model' });
		const first1 = await pending;
		expect(first1.value).toEqual({ type: 'delta', text: 'Part one. ' });
		expect((await iterator.next()).value).toEqual({ type: 'delta', text: 'Part two.' });
		await iterator.return?.();
		expect(live.state.returns).toBe(1);
	});

	it('given several calls in one step, when streamed, then each call is reported in the model order and results keep that order', async () => {
		const { provider, snapshots } = streaming([
			calling([
				['a', 'find_song', '{"query":"one"}'],
				['b', 'nope', '{}'],
				['c', 'find_song', '{"query":5}']
			]),
			said(['done'])
		]);
		const reported = sink();
		const { tool } = songTool();
		await drain(withTools(provider, [tool], { onEvent: reported.onEvent }).stream!(REQUEST));

		expect(
			reported.list.filter((event) => event.kind === 'tool').map((event) => [event.tool, event.ok])
		).toEqual([
			['find_song', true],
			[undefined, false],
			['find_song', false]
		]);
		const round = (snapshots[1] as { toolRounds: Array<{ calls: unknown[]; results: unknown[] }> })
			.toolRounds[0];
		expect(round.calls).toHaveLength(3);
		expect(round.results).toHaveLength(3);
	});

	it('given failing tools, when streamed, then the reported events carry codes only and the error text and arguments reach nobody', async () => {
		const secret = 'sk-SECRET-token';
		const { provider } = streaming([
			calling([
				['a', 'find_song', '{"query":"boom"}'],
				['b', 'find_song', '{"query":"boom"}'],
				['c', 'find_song', `{"query":"${secret}","limit":99}`]
			]),
			said(['done'])
		]);
		const reported = sink();
		const { tool } = songTool(async () => {
			throw new Error(`database password ${secret}`);
		});
		const result = await drain(
			withTools(provider, [tool], { onEvent: reported.onEvent }).stream!(REQUEST)
		);

		expect(
			reported.list.filter((event) => event.kind === 'tool').map((event) => [event.ok, event.code])
		).toEqual([
			[false, 'FAILED'],
			[false, 'DUPLICATE_CALL'],
			[false, 'INVALID_ARGUMENTS']
		]);
		expect(JSON.stringify([result.events, reported.list])).not.toMatch(/SECRET|password|boom/);
	});

	it('given a tool that times out, when streamed with fake timers, then the reported event is not ok and the loop goes on', async () => {
		vi.useFakeTimers();
		const { provider } = streaming([
			calling([['a', 'find_song', '{"query":"slow"}']]),
			said(['ok'])
		]);
		const { tool } = songTool(() => new Promise(() => undefined), { timeoutMs: 1000 });
		const reported = sink();
		const running = drain(
			withTools(provider, [tool], { onEvent: reported.onEvent }).stream!(REQUEST)
		);
		await vi.advanceTimersByTimeAsync(1000);
		const result = await running;

		expect(reported.list.find((event) => event.kind === 'tool')).toMatchObject({
			ok: false,
			code: 'TIMEOUT'
		});
		expect(textOf(result.events)).toBe('ok');
	});

	it('given tool and step events through onEvent, when streamed and when generated with the same script, then the sequences are identical', async () => {
		const script: ProviderResult[] = [
			{
				text: 'Looking.',
				provider: 'fake',
				model: 'fake-model',
				toolCalls: [
					{ id: 'a', name: 'find_song', arguments: '{"query":"one"}' },
					{ id: 'b', name: 'missing', arguments: '{}' }
				],
				inputTokens: 5,
				outputTokens: 1
			},
			{ text: 'Final.', provider: 'fake', model: 'fake-model', inputTokens: 6, outputTokens: 2 }
		];
		const viaGenerate = sink();
		const viaStream = sink();
		const queue = [...script];
		const generating: ChatProvider = { name: 'fake', generate: vi.fn(async () => queue.shift()!) };
		await withTools(generating, [songTool().tool], {
			onEvent: viaGenerate.onEvent,
			now: () => 0
		}).generate(REQUEST);
		const { provider } = streaming(script.map(resultEvents));
		await drain(
			withTools(provider, [songTool().tool], { onEvent: viaStream.onEvent, now: () => 0 }).stream!(
				REQUEST
			)
		);

		expect(viaStream.list).toEqual(viaGenerate.list);
		expect(viaStream.list.map((item) => item.kind)).toEqual(['step', 'tool', 'tool', 'step']);
	});
});

describe('withTools stream parity with generate', () => {
	const call = (id: string, query: string) => ({
		id,
		name: 'find_song',
		arguments: JSON.stringify({ query })
	});
	const scripts: Array<[string, ProviderResult[]]> = [
		[
			'an immediate answer',
			[{ text: 'Hi', provider: 'p', model: 'm', inputTokens: 5, outputTokens: 2, keyIndex: 1 }]
		],
		[
			'one tool round',
			[
				{ text: 'x', provider: 'p', model: 'm', toolCalls: [call('c1', 'a')], inputTokens: 3 },
				{ text: 'Done', provider: 'p', model: 'm2', outputTokens: 4 }
			]
		],
		[
			'two calls with an invalid one',
			[
				{
					text: '',
					provider: 'p',
					model: 'm',
					toolCalls: [call('c1', 'a'), { id: 'c2', name: 'find_song', arguments: '{bad' }]
				},
				{ text: 'Done', provider: 'p', model: 'm' }
			]
		],
		[
			'three steps with repeated and invalid ids',
			[
				{ text: '', provider: 'p', model: 'm', toolCalls: [call('bad id!', 'a')] },
				{ text: '', provider: 'p', model: 'm', toolCalls: [call('bad id!', 'a'), call('x', 'b')] },
				{ text: 'Last', provider: 'p', model: 'm', inputTokens: 1 }
			]
		],
		[
			'an unknown tool then an answer',
			[
				{
					text: '',
					provider: 'p',
					model: 'm',
					toolCalls: [{ id: 'u', name: 'ghost', arguments: '{}' }]
				},
				{ text: 'Sorry', provider: 'p', model: 'm' }
			]
		],
		[
			'more calls than the tool budget',
			[
				{
					text: '',
					provider: 'p',
					model: 'm',
					toolCalls: [
						call('1', 'a'),
						call('2', 'b'),
						call('3', 'c'),
						call('4', 'd'),
						call('5', 'e')
					]
				},
				{ text: 'Enough', provider: 'p', model: 'm' }
			]
		]
	];

	it.each(scripts)(
		'given %s, when streamed and when generated, then text, usage, requests, tool runs, step events and model requests are identical',
		async (_label, script) => {
			const generated = sink();
			const streamed = sink();
			const runA = vi.fn<Execute>(async (args) => ({ query: args.query }));
			const runB = vi.fn<Execute>(async (args) => ({ query: args.query }));
			const queue = [...script];
			const seen: unknown[] = [];
			const generating: ChatProvider = {
				name: 'p',
				generate: vi.fn(async (request: ProviderRequest) => {
					seen.push(snapshot(request));
					return queue.shift()!;
				})
			};
			const expected = await withTools(generating, [songTool(runA).tool], {
				onEvent: generated.onEvent,
				now: () => 0
			}).generate(REQUEST);
			const { provider, snapshots } = streaming(script.map(resultEvents));
			const result = await drain(
				withTools(provider, [songTool(runB).tool], { onEvent: streamed.onEvent, now: () => 0 })
					.stream!(REQUEST)
			);
			const done = doneOf(result.events);

			expect(result.error).toBeUndefined();
			expect(textOf(result.events)).toBe(expected.text);
			expect(done).toMatchObject({
				provider: expected.provider,
				model: expected.model,
				requests: expected.requests,
				...(expected.keyIndex !== undefined ? { keyIndex: expected.keyIndex } : {})
			});
			const usage = result.events.find((item) => item.type === 'usage');
			expect(usage).toEqual(
				expected.inputTokens !== undefined || expected.outputTokens !== undefined
					? {
							type: 'usage',
							...(expected.inputTokens !== undefined ? { inputTokens: expected.inputTokens } : {}),
							...(expected.outputTokens !== undefined
								? { outputTokens: expected.outputTokens }
								: {})
						}
					: undefined
			);
			expect(runB.mock.calls.map((entry) => entry[0])).toEqual(
				runA.mock.calls.map((entry) => entry[0])
			);
			expect(streamed.list).toEqual(generated.list);
			expect(snapshots).toEqual(seen);
		}
	);
});

describe('withTools stream step limit', () => {
	const call = (id: string, query: string): Item[] =>
		calling([[id, 'find_song', JSON.stringify({ query })]], {
			preamble: [`Looking for ${query}. `]
		});

	it('given calls on steps one and two and an answer on step three, when streamed, then three steps run and only the last forbids tools', async () => {
		const { provider, snapshots } = streaming([
			call('a', 'one'),
			call('b', 'two'),
			said(['final'])
		]);
		const { tool, run } = songTool();
		const result = await drain(withTools(provider, [tool]).stream!(REQUEST));

		expect(result.error).toBeUndefined();
		expect(run).toHaveBeenCalledTimes(2);
		expect(textOf(result.events)).toBe('final');
		expect(doneOf(result.events)).toMatchObject({ requests: 3 });
		expect(snapshots.map((entry) => (entry as { toolChoice?: string }).toolChoice)).toEqual([
			undefined,
			undefined,
			'none'
		]);
	});

	it('given a model that still asks for a tool on the last step, when streamed, then STEP_LIMIT is thrown, nothing more runs and no step text reached the consumer', async () => {
		const { provider, stream } = streaming([
			call('a', 'one'),
			call('b', 'two'),
			call('c', 'three'),
			said(['late'])
		]);
		const { tool, run } = songTool();
		const result = await drain(withTools(provider, [tool]).stream!(REQUEST));

		expect(result.error).toBeInstanceOf(ToolLoopError);
		expect(result.error).toMatchObject({ code: 'STEP_LIMIT' });
		expect(stream).toHaveBeenCalledTimes(3);
		expect(run).toHaveBeenCalledTimes(2);
		expect(result.events).toEqual([]);
	});

	it.each([2, 5])(
		'given maxSteps %s, when the model keeps calling, then exactly that many steps stream before STEP_LIMIT',
		async (maxSteps) => {
			const steps = Array.from({ length: maxSteps + 1 }, (_, index) =>
				call(`c${index}`, `q${index}`)
			);
			const { provider, stream } = streaming(steps);
			const result = await drain(
				withTools(provider, [songTool().tool], { maxSteps, maxToolCalls: 12 }).stream!(REQUEST)
			);

			expect(result.error).toMatchObject({ code: 'STEP_LIMIT' });
			expect(stream).toHaveBeenCalledTimes(maxSteps);
		}
	);

	it('given a total tool call budget, when a step exceeds it, then the extra calls are not run', async () => {
		const { provider } = streaming([
			calling([
				['1', 'find_song', '{"query":"a"}'],
				['2', 'find_song', '{"query":"b"}'],
				['3', 'find_song', '{"query":"c"}']
			]),
			said(['ok'])
		]);
		const { tool, run } = songTool();
		const reported = sink();
		await drain(
			withTools(provider, [tool], { maxToolCalls: 2, onEvent: reported.onEvent }).stream!(REQUEST)
		);

		expect(run).toHaveBeenCalledTimes(2);
		expect(
			reported.list.filter((event) => event.kind === 'tool').map((event) => [event.ok, event.code])
		).toEqual([
			[true, undefined],
			[true, undefined],
			[false, 'TOOL_LIMIT']
		]);
	});
});

describe('withTools stream failures and bounds', () => {
	it('given a provider that fails before any event on the first step, when streamed, then the same error is thrown and no tool runs', async () => {
		const failure = new ProviderError('RATE_LIMITED', 'fake');
		const { provider } = streaming([[failure]]);
		const { tool, run } = songTool();
		const result = await drain(withTools(provider, [tool]).stream!(REQUEST));

		expect(result.error).toBe(failure);
		expect(result.events).toEqual([]);
		expect(run).not.toHaveBeenCalled();
	});

	it('given a provider that fails after chunks of a step, when streamed, then the buffered text is never released', async () => {
		const failure = new ProviderError('UNAVAILABLE', 'fake', { category: 'read_error' });
		const { provider, closes } = streaming([[{ type: 'delta', text: 'half an answer' }, failure]]);
		const result = await drain(withTools(provider, [songTool().tool]).stream!(REQUEST));

		expect(result.error).toBe(failure);
		expect(result.events).toEqual([]);
		expect(closes).toEqual([1]);
	});

	it('given a failure on step two after a tool ran, when streamed, then the error is thrown, nothing restarts and no text was released', async () => {
		const failure = new ProviderError('TIMEOUT', 'fake');
		const { provider, stream } = streaming([
			calling([['a', 'find_song', '{"query":"x"}']]),
			[{ type: 'delta', text: 'partial' }, failure]
		]);
		const { tool, run } = songTool();
		const result = await drain(withTools(provider, [tool]).stream!(REQUEST));

		expect(result.events).toEqual([]);
		expect(result.error).toBe(failure);
		expect(stream).toHaveBeenCalledTimes(2);
		expect(run).toHaveBeenCalledTimes(1);
	});

	it('given a step that ends without a done event, when streamed, then UNAVAILABLE truncated is thrown and the text is not released', async () => {
		const { provider } = streaming([[{ type: 'delta', text: 'cut off' }]]);
		const result = await drain(withTools(provider, [songTool().tool]).stream!(REQUEST));

		expect(result.events).toEqual([]);
		expect(result.error).toBeInstanceOf(ProviderError);
		expect(result.error).toMatchObject({ code: 'UNAVAILABLE', category: 'truncated' });
	});

	it('given events after done and events of an unknown type from an inner provider, when streamed, then they are ignored and the inner stream is closed once', async () => {
		const live = controlledStream([
			{ type: 'something_new', payload: 'x' },
			{ type: 'delta', text: 'A' },
			{ type: 'done', provider: 'fake', model: 'fake-model' },
			{ type: 'delta', text: 'stale' },
			{ type: 'tool_calls', calls: [{ id: 'z', name: 'find_song', arguments: '{}' }] }
		]);
		const provider: ChatProvider = {
			name: 'fake',
			generate: vi.fn(),
			stream: () => live as AsyncIterable<ProviderStreamEvent>
		};
		const { tool, run } = songTool();
		const result = await drain(withTools(provider, [tool]).stream!(REQUEST));

		expect(result.events).toEqual([
			{ type: 'delta', text: 'A' },
			{ type: 'done', provider: 'fake', model: 'fake-model', requests: 1 }
		]);
		expect(run).not.toHaveBeenCalled();
		expect(live.state.returns).toBe(1);
	});

	it('given a tool_calls event whose calls are not a list, when streamed, then it is ignored and the step is a plain answer', async () => {
		const { provider, stream } = streaming([
			[
				{ type: 'tool_calls', calls: 5 } as unknown as ProviderStreamEvent,
				{ type: 'delta', text: 'plain' },
				{ type: 'done', provider: 'fake', model: 'fake-model' }
			]
		]);
		const { tool, run } = songTool();
		const result = await drain(withTools(provider, [tool]).stream!(REQUEST));

		expect(textOf(result.events)).toBe('plain');
		expect(stream).toHaveBeenCalledTimes(1);
		expect(run).not.toHaveBeenCalled();
	});

	it('given several tool_calls events in one step, when streamed, then they are merged in order and capped at sixteen like generate', async () => {
		const many = Array.from({ length: 20 }, (_, index): [string, string, string] => [
			`c${index}`,
			'find_song',
			`{"query":"q${index}"}`
		]);
		const { provider, snapshots } = streaming([
			[
				{
					type: 'tool_calls',
					calls: many.slice(0, 10).map(([id, name, args]) => ({ id, name, arguments: args }))
				},
				{
					type: 'tool_calls',
					calls: many.slice(10).map(([id, name, args]) => ({ id, name, arguments: args }))
				},
				{ type: 'done', provider: 'fake', model: 'fake-model' }
			],
			said(['ok'])
		]);
		const { tool, run } = songTool();
		await drain(withTools(provider, [tool], { maxToolCalls: 12 }).stream!(REQUEST));

		const round = (snapshots[1] as { toolRounds: Array<{ calls: unknown[] }> }).toolRounds[0];
		expect(round.calls).toHaveLength(16);
		expect(run).toHaveBeenCalledTimes(12);
	});

	it('given a step that buffers more than the step cap, when streamed, then UNAVAILABLE output_limit is thrown, the inner stream is closed once and nothing is released; exactly the cap is fine', async () => {
		const cap = 262_144;
		const exact = streaming([said(['x'.repeat(cap)])]);
		const okay = await drain(withTools(exact.provider, [songTool().tool]).stream!(REQUEST));
		const over = streaming([
			[{ type: 'delta', text: 'x'.repeat(cap) }, { type: 'delta', text: 'y' }, ...said(['z'])]
		]);
		const failed = await drain(withTools(over.provider, [songTool().tool]).stream!(REQUEST));

		expect(okay.error).toBeUndefined();
		expect(textOf(okay.events)).toHaveLength(cap);
		expect(failed.events).toEqual([]);
		expect(failed.error).toMatchObject({ code: 'UNAVAILABLE', category: 'output_limit' });
		expect(over.closes).toEqual([1]);
	});
});

describe('withTools stream abort and cleanup', () => {
	it('given a signal that is already aborted, when streamed, then ABORTED is thrown and the provider is never asked', async () => {
		const controller = new AbortController();
		controller.abort();
		const { provider, stream } = streaming([said(['x'])]);
		const result = await drain(
			withTools(provider, [songTool().tool]).stream!({ ...REQUEST, signal: controller.signal })
		);

		expect(result.error).toMatchObject({ code: 'ABORTED' });
		expect(stream).not.toHaveBeenCalled();
	});

	it('given an abort while a step streams, when the provider ignores it and sends one more event, then ABORTED is thrown, the step stream is closed once and nothing is released', async () => {
		const controller = new AbortController();
		const live = controlledStream([{ type: 'delta', text: 'half' }], {
			end: 'stall',
			ignoresSignal: true
		});
		const provider: ChatProvider = {
			name: 'fake',
			generate: vi.fn(),
			stream: () => live as AsyncIterable<ProviderStreamEvent>
		};
		const running = drain(
			withTools(provider, [songTool().tool]).stream!({ ...REQUEST, signal: controller.signal })
		);
		await new Promise((resolve) => setTimeout(resolve, 0));
		controller.abort();
		live.push({ type: 'delta', text: 'more' });
		const result = await running;

		expect(result.events).toEqual([]);
		expect(result.error).toMatchObject({ code: 'ABORTED' });
		expect(live.state.returns).toBe(1);
	});

	it('given an abort while a step streams, when the provider honours it with a typed error, then that error is thrown unchanged and nothing is released', async () => {
		const controller = new AbortController();
		const failure = new ProviderError('ABORTED', 'fake');
		const live = controlledStream([{ type: 'delta', text: 'half' }], { end: 'stall' });
		const provider: ChatProvider = {
			name: 'fake',
			generate: vi.fn(),
			stream: (request) =>
				(async function* (): AsyncGenerator<ProviderStreamEvent> {
					live.attach(request.signal);
					try {
						for await (const item of live) yield item as ProviderStreamEvent;
					} catch {
						throw failure;
					}
				})()
		};
		const running = drain(
			withTools(provider, [songTool().tool]).stream!({ ...REQUEST, signal: controller.signal })
		);
		await new Promise((resolve) => setTimeout(resolve, 0));
		controller.abort();
		const result = await running;

		expect(result.events).toEqual([]);
		expect(result.error).toBe(failure);
	});

	it('given an abort while a tool runs, when it fires, then the tool signal is aborted, ABORTED is thrown and no further step is requested', async () => {
		const controller = new AbortController();
		let toolSignal: AbortSignal | undefined;
		const { tool } = songTool((_, context) => {
			toolSignal = context.signal;
			return new Promise(() => undefined);
		});
		const { provider, stream } = streaming([
			calling([['a', 'find_song', '{"query":"x"}']]),
			said(['no'])
		]);
		const running = drain(
			withTools(provider, [tool]).stream!({ ...REQUEST, signal: controller.signal })
		);
		await new Promise((resolve) => setTimeout(resolve, 0));
		controller.abort();
		const result = await running;

		expect(result.error).toMatchObject({ code: 'ABORTED' });
		expect(toolSignal?.aborted).toBe(true);
		expect(stream).toHaveBeenCalledTimes(1);
		expect(result.events).toEqual([]);
	});

	it('given an abort between two calls of one step, when it fires, then the second call never runs', async () => {
		const controller = new AbortController();
		const { tool, run } = songTool(async (args) => {
			if (args.query === 'one') controller.abort();
			return { ok: true };
		});
		const { provider } = streaming([
			calling([
				['a', 'find_song', '{"query":"one"}'],
				['b', 'find_song', '{"query":"two"}']
			]),
			said(['no'])
		]);
		const result = await drain(
			withTools(provider, [tool]).stream!({ ...REQUEST, signal: controller.signal })
		);

		expect(result.error).toMatchObject({ code: 'ABORTED' });
		expect(run).toHaveBeenCalledTimes(1);
	});

	it('given an abort that lands while a tool event is reported, when the round ends, then ABORTED is thrown before another step is requested', async () => {
		const controller = new AbortController();
		const { provider, stream } = streaming([
			calling([['a', 'find_song', '{"query":"x"}']]),
			said(['no'])
		]);
		const wrapped = withTools(provider, [songTool().tool], {
			onEvent: (event) => {
				if (event.kind === 'tool') controller.abort();
			}
		});
		const result = await drain(wrapped.stream!({ ...REQUEST, signal: controller.signal }));

		expect(result.error).toMatchObject({ code: 'ABORTED' });
		expect(result.events).toEqual([]);
		expect(stream).toHaveBeenCalledTimes(1);
	});

	it('given a consumer that returns before pulling, when the iterator is returned, then no step is requested and no tool runs', async () => {
		const { provider, stream } = streaming([said(['x'])]);
		const { tool, run } = songTool();
		const iterator = withTools(provider, [tool]).stream!(REQUEST)[Symbol.asyncIterator]();
		await iterator.return?.();

		expect(stream).not.toHaveBeenCalled();
		expect(run).not.toHaveBeenCalled();
	});

	it('given a return issued while a tool is running, when the tool finishes, then the pending pull resolves with the first answer chunk, the return completes and every step stream was closed once', async () => {
		let release: (value: unknown) => void = () => undefined;
		const { tool } = songTool(() => new Promise((resolve) => (release = resolve)));
		const { provider, stream, closes } = streaming([
			calling([['a', 'find_song', '{"query":"x"}']]),
			said(['first', 'second'])
		]);
		const iterator = withTools(provider, [tool]).stream!(REQUEST)[Symbol.asyncIterator]();
		const pending = iterator.next();
		await new Promise((resolve) => setTimeout(resolve, 0));
		const closing = iterator.return?.();
		release({ ok: true });
		const first = await pending;
		await closing;

		expect(first).toEqual({ done: false, value: { type: 'delta', text: 'first' } });
		expect(await iterator.next()).toEqual({ done: true, value: undefined });
		expect(stream).toHaveBeenCalledTimes(2);
		expect(closes).toEqual([1, 1]);
	});

	it('given overlapping next calls across steps, when they settle, then events keep their order and each tool runs once', async () => {
		const { provider } = streaming([
			calling([['a', 'find_song', '{"query":"x"}']]),
			said(['A', 'B'])
		]);
		const { tool, run } = songTool();
		const iterator = withTools(provider, [tool]).stream!(REQUEST)[Symbol.asyncIterator]();
		const results = await Promise.all(Array.from({ length: 6 }, () => iterator.next()));

		expect(results.map((item) => (item.done ? 'end' : item.value.type))).toEqual([
			'delta',
			'delta',
			'done',
			'end',
			'end',
			'end'
		]);
		expect(run).toHaveBeenCalledTimes(1);
	});

	it('given a consumer that breaks out of the final burst, when the loop exits, then the finished step streams were each closed once', async () => {
		const { provider, closes } = streaming([
			calling([['a', 'find_song', '{"query":"x"}']]),
			said(['A', 'B', 'C'])
		]);
		for await (const item of withTools(provider, [songTool().tool]).stream!(REQUEST)) {
			if (item.type === 'delta') break;
		}

		expect(closes).toEqual([1, 1]);
	});
});

describe('withTools stream contexts and composition', () => {
	it('given forContext, when two streams run together, then each tool call sees its own context and a direct stream uses a fresh anonymous one', async () => {
		const seen: Array<ChatContext> = [];
		const { tool } = songTool(async (_, context) => {
			seen.push(context.ctx);
			return { ok: true };
		});
		const wrapped = withTools(
			streaming([calling([['a', 'find_song', '{"query":"1"}']]), said(['a'])]).provider,
			[tool]
		);
		const other = withTools(
			streaming([calling([['b', 'find_song', '{"query":"2"}']]), said(['b'])]).provider,
			[tool]
		);
		const one: ChatContext = { userId: 'one' };
		const two: ChatContext = { userId: 'two' };
		await Promise.all([
			drain(wrapped.forContext!(one).stream!(REQUEST)),
			drain(other.forContext!(two).stream!(REQUEST))
		]);
		const direct = withTools(
			streaming([calling([['c', 'find_song', '{"query":"3"}']]), said(['c'])]).provider,
			[tool]
		);
		await drain(direct.stream!(REQUEST));
		await drain(
			withTools(streaming([calling([['d', 'find_song', '{"query":"4"}']]), said(['d'])]).provider, [
				tool
			]).stream!(REQUEST)
		);

		expect(seen.slice(0, 2)).toEqual(expect.arrayContaining([one, two]));
		expect(seen[2]).toEqual({ userId: null });
		expect(seen[3]).toEqual({ userId: null });
		expect(seen[2]).not.toBe(seen[3]);
	});

	it('given generateWithProviderStream over a tools provider, when streamed, then the pipeline context reaches the tool and the pipeline signal reaches the provider', async () => {
		const controller = new AbortController();
		const ctx: ChatContext = { userId: 'pipeline-user' };
		const { tool, run } = songTool();
		const { provider, requests } = streaming([
			calling([['a', 'find_song', '{"query":"x"}']]),
			said(['Answer'])
		]);
		const result = await drain(
			generateWithProviderStream(withTools(provider, [tool]), { system: 'Be brief.' })({
				messages: [{ role: 'user', content: 'Which song?' }],
				userMessage: 'Which song?',
				history: [],
				documents: [],
				ctx,
				signal: controller.signal
			})
		);

		expect(textOf(result.events)).toBe('Answer');
		expect(run.mock.calls[0]?.[1].ctx).toBe(ctx);
		expect(requests.map((request) => request.signal)).toEqual([
			controller.signal,
			controller.signal
		]);
		expect((requests[0].system ?? '').startsWith('Be brief.')).toBe(true);
	});

	it('given a chain whose first member is a tool provider, when it fails before it yields anything, then the next member answers even after a tool ran', async () => {
		const early = streaming([[new ProviderError('UNAVAILABLE', 'fake')]]);
		const late = streaming([
			calling([['a', 'find_song', '{"query":"x"}']]),
			[new ProviderError('UNAVAILABLE', 'fake')]
		]);
		const next: ChatProvider = {
			name: 'next',
			generate: vi.fn(),
			stream: vi.fn(async function* (): AsyncGenerator<ProviderStreamEvent> {
				yield { type: 'delta', text: 'from next' };
				yield { type: 'done', provider: 'next', model: 'm' };
			})
		};
		const { tool, run } = songTool();
		const recovered = await drain(
			chainProviders([withTools(early.provider, [tool]), next]).stream!(REQUEST)
		);
		const afterTool = await drain(
			chainProviders([withTools(late.provider, [tool]), next]).stream!(REQUEST)
		);

		expect(textOf(recovered.events)).toBe('from next');
		expect(textOf(afterTool.events)).toBe('from next');
		expect(run).toHaveBeenCalledTimes(1);
		expect(next.stream).toHaveBeenCalledTimes(2);
	});

	it('given executeToolStream called directly, when it runs, then it yields the same events as the wrapped provider stream', async () => {
		const script = [
			calling([['a', 'find_song', '{"query":"x"}']], { preamble: ['hm'] }),
			said(['Answer'], { input: 2 })
		];
		const { tool } = songTool();
		const direct = await drain(
			executeToolStream(
				streaming(script).provider,
				REQUEST,
				compileTools([tool]),
				resolveToolOptions({ now: () => 0 })
			)
		);
		const wrapped = await drain(
			withTools(streaming(script).provider, [tool], { now: () => 0 }).stream!(REQUEST)
		);

		expect(direct).toEqual(wrapped);
		expect(textOf(direct.events)).toBe('Answer');
	});
});

describe('tool session shared by generate and stream', () => {
	it('given a session driven by hand, when a call runs and the round is committed, then the next step request carries it and usage, events and limits follow the options', async () => {
		const reported = sink();
		const { tool, run } = songTool();
		const { provider } = streaming([said(['x'])]);
		const session: ToolSession = createToolSession(
			provider,
			REQUEST,
			compileTools([tool]),
			resolveToolOptions({ onEvent: reported.onEvent, now: () => 7, maxSteps: 4 })
		);

		expect(session.signal).toBeUndefined();
		expect(session.maxSteps).toBe(4);
		expect(session.now()).toBe(7);
		const first = session.stepRequest(false);
		expect(first.system).toBe(`Base system.\n\n${TOOL_SYSTEM_RULES}`);
		expect(first).not.toHaveProperty('toolRounds');
		expect(session.stepRequest(true).toolChoice).toBe('none');
		expect(session.readCalls('nope')).toEqual([]);
		const calls = session.readCalls([
			{ id: 'a', name: 'find_song', arguments: '{"query":"one"}' },
			{ id: 'a', name: 'ghost', arguments: '{}' }
		]);
		const outcomes: ToolCallOutcome[] = [];
		for (const [index, call] of calls.entries())
			outcomes.push(await session.runCall(1, index, call));
		session.addUsage(3, undefined);
		session.addUsage(undefined, 4);
		session.addUsage('x', null);
		session.emit({ kind: 'step', step: 1, durationMs: 0, calls: 2, final: false });
		session.commit(
			'Looking.',
			outcomes.map((outcome) => outcome.echoed),
			outcomes.map((outcome) => outcome.result)
		);

		expect(run).toHaveBeenCalledTimes(1);
		expect(outcomes.map((outcome) => [outcome.name, outcome.ok])).toEqual([
			['find_song', true],
			['unknown', false]
		]);
		expect(outcomes[1].echoed.id).not.toBe(outcomes[0].echoed.id);
		expect(session.totals()).toEqual({ inputTokens: 3, outputTokens: 4 });
		expect(session.stepRequest(false).toolRounds).toHaveLength(1);
		expect(reported.list.map((event) => event.kind)).toEqual(['tool', 'tool', 'step']);
		expect(session.aborted()).toMatchObject({ code: 'ABORTED' });
	});

	it('given executeToolLoop called directly, when it runs, then it returns what the wrapped provider generates', async () => {
		const script: ProviderResult[] = [
			{
				text: 'Looking.',
				provider: 'fake',
				model: 'fake-model',
				toolCalls: [{ id: 'a', name: 'find_song', arguments: '{"query":"x"}' }],
				inputTokens: 1
			},
			{ text: 'Done.', provider: 'fake', model: 'fake-model', outputTokens: 2 }
		];
		const make = (): ChatProvider => {
			const queue = [...script];
			return { name: 'fake', generate: vi.fn(async () => queue.shift()!) };
		};
		const { tool } = songTool();
		const direct = await executeToolLoop(
			make(),
			REQUEST,
			compileTools([tool]),
			resolveToolOptions({ now: () => 0 })
		);
		const wrapped = await withTools(make(), [tool], { now: () => 0 }).generate(REQUEST);

		expect(direct).toEqual(wrapped);
		expect(direct.requests).toBe(2);
	});
});
