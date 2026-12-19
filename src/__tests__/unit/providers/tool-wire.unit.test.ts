import { describe, expect, it, vi } from 'vitest';
import { anthropic } from '../../../lib/providers/anthropic.js';
import { ProviderError } from '../../../lib/providers/errors.js';
import { openAICompatible } from '../../../lib/providers/openai-compatible.js';
import type {
	AnthropicClientLike,
	ProviderEvent,
	ProviderRequest,
	ProviderTool,
	ProviderToolRound
} from '../../../lib/providers/types.js';

const TOOLS: ProviderTool[] = [
	{
		name: 'find_song',
		description: 'Look up a song.',
		parameters: {
			type: 'object',
			properties: { query: { type: 'string', maxLength: 100 } },
			required: ['query'],
			additionalProperties: false
		}
	},
	{
		name: 'now',
		description: 'Current time.',
		parameters: { type: 'object', properties: {}, required: [], additionalProperties: false }
	}
];
const ROUND: ProviderToolRound = {
	text: 'Checking.',
	calls: [
		{ id: 'call_a', name: 'find_song', arguments: '{"query":"seven"}' },
		{ id: 'call_b', name: 'now', arguments: '{}' }
	],
	results: [
		{ content: '<tool_result name="find_song" status="ok">\n{}\n</tool_result>' },
		{
			content: '<tool_result name="now" status="error">\n{}\n</tool_result>',
			isError: true
		}
	]
};
const BASE: ProviderRequest = {
	system: 'Fixed prompt.',
	messages: [{ role: 'user', content: 'Which song is 7?' }]
};

function completion(
	message: Record<string, unknown>,
	usage = { prompt_tokens: 20, completion_tokens: 4 }
) {
	return { choices: [{ message: { role: 'assistant', ...message } }], usage };
}

function fakeFetch(bodies: unknown[]) {
	const queue = [...bodies];
	const sent: string[] = [];
	const fn = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
		sent.push(String(init?.body ?? ''));
		const next = queue.shift();
		if (next === undefined) throw new Error('fake fetch script exhausted');
		return new Response(JSON.stringify(next), { status: 200 });
	});
	return { fetch: fn as unknown as typeof fetch, sent };
}

async function rejection(promise: Promise<unknown>): Promise<ProviderError> {
	try {
		await promise;
	} catch (error) {
		expect(error).toBeInstanceOf(ProviderError);
		return error as ProviderError;
	}
	throw new Error('expected the provider to reject');
}

describe('openAICompatible tool wire', () => {
	function make(bodies: unknown[], options: Record<string, unknown> = {}) {
		const { fetch, sent } = fakeFetch(bodies);
		const provider = openAICompatible({ keys: ['gsk_one'], fetch, models: ['m1'], ...options });
		return { provider, sent };
	}

	it('given no tool fields, when generating, then the body is exactly the pre-tools body', async () => {
		const { provider, sent } = make([completion({ content: 'Plain.' })]);

		await provider.generate(BASE);

		expect(sent[0]).toBe(
			JSON.stringify({
				model: 'm1',
				messages: [{ role: 'system', content: 'Fixed prompt.' }, ...BASE.messages],
				temperature: 0.2,
				max_tokens: 500,
				stream: false
			})
		);
	});

	it('given tool rounds but no tools, when generating, then the rounds are ignored and no tool field is sent', async () => {
		const { provider, sent } = make([completion({ content: 'Plain.' })]);

		await provider.generate({ ...BASE, toolRounds: [ROUND], toolChoice: 'none', tools: [] });

		const body = JSON.parse(sent[0] ?? '{}') as Record<string, unknown>;
		expect(Object.keys(body)).toStrictEqual([
			'model',
			'messages',
			'temperature',
			'max_tokens',
			'stream'
		]);
		expect((body.messages as unknown[]).length).toBe(2);
	});

	it('given tools, when generating, then the body lists them as OpenAI functions after the standard keys and sends no tool_choice', async () => {
		const { provider, sent } = make([completion({ content: 'Plain.' })]);

		await provider.generate({ ...BASE, tools: TOOLS });

		const body = JSON.parse(sent[0] ?? '{}') as Record<string, unknown>;
		expect(Object.keys(body)).toStrictEqual([
			'model',
			'messages',
			'temperature',
			'max_tokens',
			'stream',
			'tools'
		]);
		expect(body.tools).toStrictEqual([
			{
				type: 'function',
				function: {
					name: 'find_song',
					description: 'Look up a song.',
					parameters: TOOLS[0]?.parameters
				}
			},
			{
				type: 'function',
				function: { name: 'now', description: 'Current time.', parameters: TOOLS[1]?.parameters }
			}
		]);
	});

	it('given strictTools, when generating with tools, then every function carries strict true and only then', async () => {
		const strict = make([completion({ content: 'a' })], { strictTools: true });
		const lax = make([completion({ content: 'a' })], { strictTools: false });

		await strict.provider.generate({ ...BASE, tools: TOOLS });
		await lax.provider.generate({ ...BASE, tools: TOOLS });

		const flags = (text: string | undefined) =>
			(JSON.parse(text ?? '{}') as { tools: Array<{ function: { strict?: boolean } }> }).tools.map(
				(entry) => entry.function.strict
			);
		expect(flags(strict.sent[0])).toStrictEqual([true, true]);
		expect(flags(lax.sent[0])).toStrictEqual([undefined, undefined]);
	});

	it('given toolChoice none, when generating, then tool_choice none is sent and auto stays implicit', async () => {
		const { provider, sent } = make([completion({ content: 'a' }), completion({ content: 'b' })]);

		await provider.generate({ ...BASE, tools: TOOLS, toolChoice: 'none' });
		await provider.generate({ ...BASE, tools: TOOLS, toolChoice: 'auto' });

		expect((JSON.parse(sent[0] ?? '{}') as { tool_choice?: string }).tool_choice).toBe('none');
		expect('tool_choice' in (JSON.parse(sent[1] ?? '{}') as object)).toBe(false);
	});

	it('given a tool round, when generating, then the assistant tool calls and the tool results follow the turns in order', async () => {
		const { provider, sent } = make([completion({ content: 'Song 7.' })]);

		await provider.generate({ ...BASE, tools: TOOLS, toolRounds: [ROUND] });

		expect((JSON.parse(sent[0] ?? '{}') as { messages: unknown[] }).messages).toStrictEqual([
			{ role: 'system', content: 'Fixed prompt.' },
			{ role: 'user', content: 'Which song is 7?' },
			{
				role: 'assistant',
				content: 'Checking.',
				tool_calls: [
					{
						id: 'call_a',
						type: 'function',
						function: { name: 'find_song', arguments: '{"query":"seven"}' }
					},
					{ id: 'call_b', type: 'function', function: { name: 'now', arguments: '{}' } }
				]
			},
			{ role: 'tool', tool_call_id: 'call_a', content: ROUND.results[0]?.content },
			{ role: 'tool', tool_call_id: 'call_b', content: ROUND.results[1]?.content }
		]);
	});

	it('given a round without preamble text, when generating, then the assistant content is null', async () => {
		const { provider, sent } = make([completion({ content: 'x' })]);

		await provider.generate({
			...BASE,
			tools: TOOLS,
			toolRounds: [
				{ ...ROUND, text: '' },
				{ ...ROUND, text: 'Second.' }
			]
		});

		const messages = (
			JSON.parse(sent[0] ?? '{}') as { messages: Array<{ role: string; content: unknown }> }
		).messages;
		const assistants = messages.filter((message) => message.role === 'assistant');
		expect(assistants.map((message) => message.content)).toStrictEqual([null, 'Second.']);
	});

	it('given a reply with tool calls and null content, when parsed, then the calls come back with empty text and usage', async () => {
		const { provider } = make([
			completion({
				content: null,
				tool_calls: [
					{
						id: 'x1',
						type: 'function',
						function: { name: 'find_song', arguments: '{"query":"a"}' }
					},
					{ id: 'x2', type: 'function', function: { name: 'now', arguments: '' } }
				]
			})
		]);

		const result = await provider.generate({ ...BASE, tools: TOOLS });

		expect(result).toStrictEqual({
			text: '',
			provider: 'groq',
			model: 'm1',
			keyIndex: 0,
			toolCalls: [
				{ id: 'x1', name: 'find_song', arguments: '{"query":"a"}' },
				{ id: 'x2', name: 'now', arguments: '' }
			],
			inputTokens: 20,
			outputTokens: 4
		});
	});

	it('given tool calls with text, when parsed, then both the text and the calls are returned', async () => {
		const { provider } = make([
			completion({
				content: 'One moment.',
				tool_calls: [{ id: 'x1', type: 'function', function: { name: 'now', arguments: '{}' } }]
			})
		]);

		const result = await provider.generate({ ...BASE, tools: TOOLS });

		expect(result.text).toBe('One moment.');
		expect(result.toolCalls).toStrictEqual([{ id: 'x1', name: 'now', arguments: '{}' }]);
	});

	it('given odd tool call shapes, when parsed, then arguments objects are stringified and unusable entries are skipped', async () => {
		const { provider } = make([
			completion({
				content: '',
				tool_calls: [
					null,
					'x',
					{ id: 1, function: null },
					{ id: 'ok', function: { name: 'find_song', arguments: { query: 'obj' } } },
					{ function: { name: 5, arguments: 7 } }
				]
			})
		]);

		const result = await provider.generate({ ...BASE, tools: TOOLS });

		expect(result.toolCalls).toStrictEqual([
			{ id: 'ok', name: 'find_song', arguments: '{"query":"obj"}' },
			{ id: '', name: '', arguments: '' }
		]);
	});

	it('given forty tool calls, when parsed, then only sixteen are returned', async () => {
		const calls = Array.from({ length: 40 }, (_, index) => ({
			id: `c${index}`,
			type: 'function',
			function: { name: 'now', arguments: '{}' }
		}));
		const { provider } = make([completion({ content: '', tool_calls: calls })]);

		const result = await provider.generate({ ...BASE, tools: TOOLS });

		expect(result.toolCalls).toHaveLength(16);
		expect(result.toolCalls?.[15]?.id).toBe('c15');
	});

	it('given tool calls in a reply to a request without tools, when parsed, then they are ignored and a blank reply is unavailable', async () => {
		const { provider } = make([
			completion({
				content: null,
				tool_calls: [{ id: 'x', type: 'function', function: { name: 'now', arguments: '{}' } }]
			})
		]);

		const error = await rejection(provider.generate(BASE));

		expect(error.code).toBe('UNAVAILABLE');
	});

	it('given a reply with neither text nor tool calls, when parsed, then it is unavailable with or without tools', async () => {
		const { provider } = make([
			completion({ content: '  ', tool_calls: [] }),
			completion({ content: null })
		]);

		const first = await rejection(provider.generate({ ...BASE, tools: TOOLS }));
		const second = await rejection(provider.generate({ ...BASE, tools: TOOLS }));

		expect([first.code, second.code]).toStrictEqual(['UNAVAILABLE', 'UNAVAILABLE']);
	});

	it('given a round whose results do not match its calls, or a malformed round, when generating, then it fails BAD_REQUEST before any request', async () => {
		const { provider, sent } = make([completion({ content: 'x' })]);
		const rounds: unknown[] = [
			{ ...ROUND, results: [ROUND.results[0]] },
			{ ...ROUND, calls: 'nope' },
			{ ...ROUND, text: 5 },
			null,
			{ ...ROUND, results: [{ content: 5 }, { content: 'x' }] },
			{ ...ROUND, calls: [{ id: 1, name: 'x', arguments: '{}' }, ROUND.calls[1]] }
		];

		for (const round of rounds) {
			const error = await rejection(
				provider.generate({ ...BASE, tools: TOOLS, toolRounds: [round as ProviderToolRound] })
			);
			expect(error.code).toBe('BAD_REQUEST');
		}
		expect(sent).toHaveLength(0);
	});

	it('given events, when a tool run is attempted, then the provider events stay content-free', async () => {
		const events: ProviderEvent[] = [];
		const { provider } = make(
			[
				completion({
					content: '',
					tool_calls: [
						{
							id: 'x',
							type: 'function',
							function: { name: 'now', arguments: '{"secret":"S3CRET"}' }
						}
					]
				})
			],
			{ onEvent: (event: ProviderEvent) => void events.push(event) }
		);

		await provider.generate({ ...BASE, tools: TOOLS, toolRounds: [ROUND] });

		expect(JSON.stringify(events)).not.toContain('S3CRET');
		expect(JSON.stringify(events)).not.toContain('find_song');
		expect(events[0]).toMatchObject({ kind: 'attempt', outcome: 'ok' });
	});

	it('given a strictTools value that is not a boolean, when created, then a TypeError is thrown', () => {
		expect(() =>
			openAICompatible({ keys: ['k'], strictTools: 'yes' as unknown as boolean })
		).toThrow(TypeError);
	});
});

function message(overrides: Record<string, unknown> = {}) {
	return {
		id: 'msg_1',
		type: 'message',
		role: 'assistant',
		model: 'claude-opus-5-5',
		content: [{ type: 'text', text: 'Plain.' }],
		stop_reason: 'end_turn',
		stop_details: null,
		usage: { input_tokens: 90, output_tokens: 7 },
		...overrides
	};
}

function fakeClient(replies: unknown[]) {
	const queue = [...replies];
	const create = vi.fn<(params: Record<string, unknown>, options?: unknown) => Promise<unknown>>(
		async () => {
			const next = queue.shift();
			if (next === undefined) throw new Error('fake client script exhausted');
			return next;
		}
	);
	const client: AnthropicClientLike = { beta: { messages: { create } } };
	return { client, create };
}

describe('anthropic tool wire', () => {
	it('given no tool fields, when generating, then the params are exactly the pre-tools params', async () => {
		const { client, create } = fakeClient([message()]);

		await anthropic({ client }).generate(BASE);

		expect(create.mock.calls[0]?.[0]).toStrictEqual({
			model: 'claude-opus-5-5',
			max_tokens: 1024,
			output_config: { effort: 'low' },
			betas: ['server-side-fallback-2026-07-01'],
			fallbacks: 'default',
			system: [{ type: 'text', text: 'Fixed prompt.', cache_control: { type: 'ephemeral' } }],
			messages: BASE.messages
		});
		expect(create.mock.calls[0]?.[0].messages).toBe(BASE.messages);
	});

	it('given tool rounds but no tools, when generating, then the rounds are ignored', async () => {
		const { client, create } = fakeClient([message()]);

		await anthropic({ client }).generate({ ...BASE, toolRounds: [ROUND], tools: [] });

		expect('tools' in (create.mock.calls[0]?.[0] ?? {})).toBe(false);
		expect(create.mock.calls[0]?.[0].messages).toBe(BASE.messages);
	});

	it('given tools, when generating, then they are sent as Anthropic tools with input_schema and tool_choice auto', async () => {
		const { client, create } = fakeClient([message()]);

		await anthropic({ client }).generate({ ...BASE, tools: TOOLS });

		const params = create.mock.calls[0]?.[0] ?? {};
		expect(params.tools).toStrictEqual([
			{ name: 'find_song', description: 'Look up a song.', input_schema: TOOLS[0]?.parameters },
			{ name: 'now', description: 'Current time.', input_schema: TOOLS[1]?.parameters }
		]);
		expect(params.tool_choice).toStrictEqual({ type: 'auto' });
		expect(params.output_config).toStrictEqual({ effort: 'low' });
		expect('temperature' in params).toBe(false);
	});

	it('given strictTools, when generating with tools, then each tool carries strict true and only then', async () => {
		const strict = fakeClient([message()]);
		const lax = fakeClient([message()]);

		await anthropic({ client: strict.client, strictTools: true }).generate({
			...BASE,
			tools: TOOLS
		});
		await anthropic({ client: lax.client }).generate({ ...BASE, tools: TOOLS });

		const flags = (params: Record<string, unknown> | undefined) =>
			(params?.tools as Array<{ strict?: boolean }>).map((tool) => tool.strict);
		expect(flags(strict.create.mock.calls[0]?.[0])).toStrictEqual([true, true]);
		expect(flags(lax.create.mock.calls[0]?.[0])).toStrictEqual([undefined, undefined]);
	});

	it('given toolChoice none, when generating, then tool_choice is none', async () => {
		const { client, create } = fakeClient([message()]);

		await anthropic({ client }).generate({ ...BASE, tools: TOOLS, toolChoice: 'none' });

		expect(create.mock.calls[0]?.[0].tool_choice).toStrictEqual({ type: 'none' });
	});

	it('given provider level tools and request tools, when generating, then the provider tools come first', async () => {
		const { client, create } = fakeClient([message()]);
		const server = { type: 'web_search_20250305', name: 'web_search' };

		await anthropic({ client, tools: [server] }).generate({ ...BASE, tools: TOOLS });

		const names = (create.mock.calls[0]?.[0].tools as Array<{ name: string }>).map(
			(tool) => tool.name
		);
		expect(names).toStrictEqual(['web_search', 'find_song', 'now']);
	});

	it('given only provider level tools, when generating, then the earlier behaviour is unchanged', async () => {
		const { client, create } = fakeClient([message()]);
		const server = { type: 'web_search_20250305', name: 'web_search' };

		await anthropic({ client, tools: [server] }).generate(BASE);

		expect(create.mock.calls[0]?.[0].tools).toStrictEqual([server]);
		expect(create.mock.calls[0]?.[0].tool_choice).toStrictEqual({ type: 'auto' });
	});

	it('given a tool round, when generating, then the turns are followed by an assistant message with text and tool_use blocks and one user message with all tool_result blocks', async () => {
		const { client, create } = fakeClient([message()]);

		await anthropic({ client }).generate({ ...BASE, tools: TOOLS, toolRounds: [ROUND] });

		expect(create.mock.calls[0]?.[0].messages).toStrictEqual([
			{ role: 'user', content: 'Which song is 7?' },
			{
				role: 'assistant',
				content: [
					{ type: 'text', text: 'Checking.' },
					{ type: 'tool_use', id: 'call_a', name: 'find_song', input: { query: 'seven' } },
					{ type: 'tool_use', id: 'call_b', name: 'now', input: {} }
				]
			},
			{
				role: 'user',
				content: [
					{ type: 'tool_result', tool_use_id: 'call_a', content: ROUND.results[0]?.content },
					{
						type: 'tool_result',
						tool_use_id: 'call_b',
						content: ROUND.results[1]?.content,
						is_error: true
					}
				]
			}
		]);
	});

	it('given a round without text and with unusable arguments, when generating, then there is no text block and the input is an empty object', async () => {
		const { client, create } = fakeClient([message()]);
		const round: ToolRoundFixture = {
			text: '  ',
			calls: [
				{ id: 'a', name: 'now', arguments: '[1,2]' },
				{ id: 'b', name: 'now', arguments: 'not json' },
				{ id: 'c', name: 'now', arguments: '' }
			],
			results: [{ content: 'r1' }, { content: 'r2' }, { content: 'r3' }]
		};

		await anthropic({ client }).generate({ ...BASE, tools: TOOLS, toolRounds: [round] });

		const messages = create.mock.calls[0]?.[0].messages as Array<{
			role: string;
			content: unknown[];
		}>;
		expect(messages[1]?.content).toStrictEqual([
			{ type: 'tool_use', id: 'a', name: 'now', input: {} },
			{ type: 'tool_use', id: 'b', name: 'now', input: {} },
			{ type: 'tool_use', id: 'c', name: 'now', input: {} }
		]);
	});

	it('given two rounds, when generating, then roles alternate in order', async () => {
		const { client, create } = fakeClient([message()]);

		await anthropic({ client }).generate({ ...BASE, tools: TOOLS, toolRounds: [ROUND, ROUND] });

		const messages = create.mock.calls[0]?.[0].messages as Array<{ role: string }>;
		expect(messages.map((entry) => entry.role)).toStrictEqual([
			'user',
			'assistant',
			'user',
			'assistant',
			'user'
		]);
	});

	it('given a tool_use reply, when parsed, then the calls come back with text, stringified input and usage', async () => {
		const { client } = fakeClient([
			message({
				stop_reason: 'tool_use',
				content: [
					{ type: 'text', text: 'Looking.' },
					{ type: 'tool_use', id: 'tu_1', name: 'find_song', input: { query: 'seven' } },
					{ type: 'tool_use', id: 'tu_2', name: 'now', input: {} }
				]
			})
		]);

		const result = await anthropic({ client }).generate({ ...BASE, tools: TOOLS });

		expect(result).toStrictEqual({
			text: 'Looking.',
			provider: 'anthropic',
			model: 'claude-opus-5-5',
			toolCalls: [
				{ id: 'tu_1', name: 'find_song', arguments: '{"query":"seven"}' },
				{ id: 'tu_2', name: 'now', arguments: '{}' }
			],
			inputTokens: 90,
			outputTokens: 7
		});
	});

	it('given a tool_use reply without text, when parsed, then empty text is accepted', async () => {
		const { client } = fakeClient([
			message({
				stop_reason: 'tool_use',
				content: [{ type: 'tool_use', id: 'tu_1', name: 'now', input: {} }]
			})
		]);

		const result = await anthropic({ client }).generate({ ...BASE, tools: TOOLS });

		expect(result.text).toBe('');
		expect(result.toolCalls).toHaveLength(1);
	});

	it('given tool_use blocks with a stop reason other than tool_use, when parsed, then they are ignored', async () => {
		const blocks = [{ type: 'tool_use', id: 'tu_1', name: 'now', input: {} }];
		const { client } = fakeClient([
			message({ stop_reason: 'max_tokens', content: blocks }),
			message({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'Fine.' }, ...blocks] })
		]);
		const provider = anthropic({ client });

		const first = await rejection(provider.generate({ ...BASE, tools: TOOLS }));
		const second = await provider.generate({ ...BASE, tools: TOOLS });

		expect(first.code).toBe('UNAVAILABLE');
		expect(second).toMatchObject({ text: 'Fine.' });
		expect('toolCalls' in second).toBe(false);
	});

	it('given tool_use blocks in a reply to a request without request tools, when parsed, then they are ignored', async () => {
		const { client } = fakeClient([
			message({
				stop_reason: 'tool_use',
				content: [{ type: 'tool_use', id: 'tu_1', name: 'now', input: {} }]
			})
		]);

		const error = await rejection(anthropic({ client }).generate(BASE));

		expect(error.code).toBe('UNAVAILABLE');
	});

	it('given unusual tool_use blocks, when parsed, then bad inputs become empty arguments and at most sixteen calls are kept', async () => {
		const circular: Record<string, unknown> = {};
		circular.self = circular;
		const many = Array.from({ length: 30 }, (_, index) => ({
			type: 'tool_use',
			id: `t${index}`,
			name: 'now',
			input: {}
		}));
		const { client } = fakeClient([
			message({
				stop_reason: 'tool_use',
				content: [
					{ type: 'tool_use', id: 5, name: 7, input: circular },
					{ type: 'tool_use', id: 'x', name: 'now', input: 'str' },
					null,
					{ type: 'other' }
				]
			}),
			message({ stop_reason: 'tool_use', content: many })
		]);
		const provider = anthropic({ client });

		const odd = await provider.generate({ ...BASE, tools: TOOLS });
		const capped = await provider.generate({ ...BASE, tools: TOOLS });

		expect(odd.toolCalls).toStrictEqual([
			{ id: '', name: '', arguments: '' },
			{ id: 'x', name: 'now', arguments: '' }
		]);
		expect(capped.toolCalls).toHaveLength(16);
	});

	it('given a refusal, when tools were requested, then it is still REFUSED', async () => {
		const { client } = fakeClient([
			message({ stop_reason: 'refusal', stop_details: { category: 'cyber' }, content: [] })
		]);

		const error = await rejection(anthropic({ client }).generate({ ...BASE, tools: TOOLS }));

		expect(error).toMatchObject({ code: 'REFUSED', category: 'cyber' });
	});

	it('given a malformed round, when generating, then it fails BAD_REQUEST before any SDK call', async () => {
		const { client, create } = fakeClient([message()]);
		const provider = anthropic({ client });

		const error = await rejection(
			provider.generate({ ...BASE, tools: TOOLS, toolRounds: [{ ...ROUND, results: [] }] })
		);

		expect(error.code).toBe('BAD_REQUEST');
		expect(create).not.toHaveBeenCalled();
	});

	it('given an anthropic strictTools value that is not a boolean, when created, then a TypeError is thrown', () => {
		expect(() => anthropic({ strictTools: 1 as unknown as boolean })).toThrow(TypeError);
	});
});

type ToolRoundFixture = ProviderToolRound;
