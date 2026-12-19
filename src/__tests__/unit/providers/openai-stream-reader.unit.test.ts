import { describe, expect, it, vi } from 'vitest';

import {
	createOpenAIStreamReader,
	type OpenAIStreamReader,
	type OpenAIStreamReaderOptions,
	type OpenAIStreamStep,
	type OpenAIStreamSummary
} from '../../../lib/providers/openai-stream.js';

vi.setConfig({ testTimeout: 60_000 });

function reader(overrides: Partial<OpenAIStreamReaderOptions> = {}): OpenAIStreamReader {
	return createOpenAIStreamReader({ withTools: true, maxOutputChars: 1000, ...overrides });
}

function chunk(delta: Record<string, unknown>, extra: Record<string, unknown> = {}): string {
	return JSON.stringify({ choices: [{ index: 0, delta }], ...extra });
}

function toolDelta(
	index: number | undefined,
	parts: { id?: string; name?: string; arguments?: string }
): string {
	return chunk({
		tool_calls: [
			{
				...(index !== undefined ? { index } : {}),
				...(parts.id !== undefined ? { id: parts.id } : {}),
				type: 'function',
				function: {
					...(parts.name !== undefined ? { name: parts.name } : {}),
					...(parts.arguments !== undefined ? { arguments: parts.arguments } : {})
				}
			}
		]
	});
}

describe('createOpenAIStreamReader content', () => {
	it('given content deltas, when pushed, then each step carries its text and counts as a parsed event', () => {
		const stream = reader();
		const first: OpenAIStreamStep = stream.push(chunk({ content: 'Hel' }));
		const second = stream.push(chunk({ content: 'lo' }));
		expect(first).toEqual({
			text: 'Hel',
			parsed: true,
			done: false,
			failed: false,
			overLimit: false
		});
		expect(second.text).toBe('lo');
		expect(stream.summary().outputChars).toBe(5);
	});

	it('given null, empty and role-only deltas, when pushed, then they produce no text and no parsed event', () => {
		const stream = reader();
		for (const delta of [
			{ role: 'assistant', content: '' },
			{ content: null },
			{},
			{ role: 'assistant' }
		]) {
			const step = stream.push(chunk(delta));
			expect(step.text).toBe('');
			expect(step.parsed).toBe(false);
		}
		expect(stream.summary().outputChars).toBe(0);
	});

	it('given reasoning, reasoning_content and refusal fields, when pushed, then they are ignored', () => {
		const stream = reader();
		const step = stream.push(
			chunk({ reasoning: 'secret', reasoning_content: 'more', refusal: 'no', content: 'ok' })
		);
		expect(step.text).toBe('ok');
		const only = stream.push(chunk({ reasoning: 'x', reasoning_content: 'y' }));
		expect(only.text).toBe('');
		expect(only.parsed).toBe(false);
	});

	it('given several choices, when pushed, then only the first one is read', () => {
		const stream = reader();
		const step = stream.push(
			JSON.stringify({
				choices: [
					{ index: 0, delta: { content: 'A' } },
					{ index: 1, delta: { content: 'B' } }
				]
			})
		);
		expect(step.text).toBe('A');
	});

	it('given a message with non string content shapes, when pushed, then they are ignored', () => {
		const stream = reader();
		for (const content of [1, true, ['a'], { text: 'a' }]) {
			expect(stream.push(chunk({ content })).text).toBe('');
		}
	});

	it('given [DONE] with whitespace and empty data, when pushed, then DONE ends and empty data is ignored without counting', () => {
		const stream = reader();
		expect(stream.push('').done).toBe(false);
		expect(stream.push('   ').done).toBe(false);
		expect(stream.push(' [DONE] ').done).toBe(true);
		expect(stream.malformed).toBe(0);
	});

	it('given a finish_reason, when pushed, then the summary reports the stream as finished', () => {
		const stream = reader();
		expect(stream.summary().finished).toBe(false);
		stream.push(JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: null }] }));
		expect(stream.summary().finished).toBe(false);
		stream.push(JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }));
		expect(stream.summary().finished).toBe(true);
	});
});

describe('createOpenAIStreamReader malformed and error chunks', () => {
	it('given broken JSON and non object values, when pushed, then each is skipped and counted without leaking content', () => {
		const stream = reader();
		for (const data of [
			'{"choices":[{"delta":{"content":"SECRET',
			'not json',
			'[1,2]',
			'"text"',
			'42',
			'null'
		]) {
			const step = stream.push(data);
			expect(step).toEqual({
				text: '',
				parsed: false,
				done: false,
				failed: false,
				overLimit: false
			});
		}
		expect(stream.malformed).toBe(6);
		expect(JSON.stringify(stream.summary())).not.toContain('SECRET');
		stream.push(chunk({ content: 'fine' }));
		expect(stream.summary().malformed).toBe(6);
	});

	it('given an error object in a chunk, when pushed, then the step is failed and carries no message', () => {
		const stream = reader();
		const step = stream.push(JSON.stringify({ error: { message: 'secret detail', type: 'x' } }));
		expect(step.failed).toBe(true);
		expect(JSON.stringify(step)).not.toContain('secret detail');
		expect(reader().push(JSON.stringify({ error: null, choices: [] })).failed).toBe(false);
	});
});

describe('createOpenAIStreamReader usage', () => {
	it('given a usage chunk with no choices, when pushed, then the counts are kept and it counts as a parsed event', () => {
		const stream = reader();
		const step = stream.push(
			JSON.stringify({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 7 } })
		);
		expect(step.parsed).toBe(true);
		expect(step.text).toBe('');
		expect(stream.summary()).toMatchObject({ inputTokens: 12, outputTokens: 7 });
	});

	it('given usage null, bad counts and a later usage chunk, when pushed, then only real counts count and the latest wins', () => {
		const stream = reader();
		expect(stream.push(chunk({ content: 'a' }, { usage: null })).parsed).toBe(true);
		stream.push(
			JSON.stringify({ choices: [], usage: { prompt_tokens: '3', completion_tokens: null } })
		);
		expect(stream.summary().inputTokens).toBeUndefined();
		expect(stream.summary().outputTokens).toBeUndefined();
		stream.push(JSON.stringify({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 2 } }));
		stream.push(JSON.stringify({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 6 } }));
		expect(stream.summary()).toMatchObject({ inputTokens: 5, outputTokens: 6 });
	});

	it('given only one count, when pushed, then the other stays absent', () => {
		const stream = reader();
		stream.push(JSON.stringify({ choices: [], usage: { completion_tokens: 4 } }));
		const summary: OpenAIStreamSummary = stream.summary();
		expect(summary.outputTokens).toBe(4);
		expect('inputTokens' in summary).toBe(false);
	});
});

describe('createOpenAIStreamReader tool calls', () => {
	it('given argument fragments for one call, when pushed, then they are concatenated and id and name are read once', () => {
		const stream = reader();
		stream.push(toolDelta(0, { id: 'call_1', name: 'lookup', arguments: '' }));
		stream.push(toolDelta(0, { arguments: '{"q":' }));
		stream.push(toolDelta(0, { arguments: '"abc"}' }));
		expect(stream.summary().toolCalls).toEqual([
			{ id: 'call_1', name: 'lookup', arguments: '{"q":"abc"}' }
		]);
	});

	it('given calls arriving out of order and interleaved, when summarised, then they are ordered by index with their own fragments', () => {
		const stream = reader();
		stream.push(toolDelta(1, { id: 'b', name: 'second', arguments: '{"x"' }));
		stream.push(toolDelta(0, { id: 'a', name: 'first', arguments: '{"y"' }));
		stream.push(toolDelta(1, { arguments: ':2}' }));
		stream.push(toolDelta(0, { arguments: ':1}' }));
		expect(stream.summary().toolCalls).toEqual([
			{ id: 'a', name: 'first', arguments: '{"y":1}' },
			{ id: 'b', name: 'second', arguments: '{"x":2}' }
		]);
	});

	it('given a name repeated in later deltas, when pushed, then the first name wins and is never doubled', () => {
		const stream = reader();
		stream.push(toolDelta(0, { id: 'a', name: 'lookup' }));
		stream.push(toolDelta(0, { name: 'lookup', arguments: '{}' }));
		expect(stream.summary().toolCalls[0].name).toBe('lookup');
	});

	it('given deltas without an index, when pushed, then fragments without an id extend the last call and a new id starts the next one', () => {
		const stream = reader();
		stream.push(toolDelta(undefined, { id: 'a', name: 'one', arguments: '{"a"' }));
		stream.push(toolDelta(undefined, { arguments: ':1}' }));
		stream.push(toolDelta(undefined, { id: 'a', arguments: '' }));
		stream.push(toolDelta(undefined, { id: 'b', name: 'two', arguments: '{}' }));
		expect(stream.summary().toolCalls).toEqual([
			{ id: 'a', name: 'one', arguments: '{"a":1}' },
			{ id: 'b', name: 'two', arguments: '{}' }
		]);
	});

	it('given a call with no id at all, when summarised, then the id is an empty string for the loop to repair', () => {
		const stream = reader();
		stream.push(toolDelta(0, { name: 'lookup', arguments: '{}' }));
		expect(stream.summary().toolCalls).toEqual([{ id: '', name: 'lookup', arguments: '{}' }]);
	});

	it('given tool deltas when no tools were sent, when pushed, then they are ignored like a non streaming reply', () => {
		const stream = reader({ withTools: false });
		const step = stream.push(toolDelta(0, { id: 'a', name: 'lookup', arguments: '{}' }));
		expect(step.parsed).toBe(false);
		expect(stream.summary().toolCalls).toEqual([]);
		expect(stream.summary().outputChars).toBe(0);
	});

	it('given a tool delta, when pushed, then it counts as a parsed event with no text', () => {
		const stream = reader();
		const step = stream.push(toolDelta(0, { id: 'a', name: 'lookup' }));
		expect(step).toMatchObject({ text: '', parsed: true });
	});

	it('given more than sixteen calls and absurd indexes, when pushed, then only sixteen are kept and bad indexes are dropped', () => {
		const stream = reader({ maxOutputChars: 100_000 });
		for (let index = 0; index < 20; index += 1) {
			stream.push(toolDelta(index, { id: `c${index}`, name: 'lookup', arguments: '{}' }));
		}
		stream.push(toolDelta(100_000, { id: 'far', name: 'lookup' }));
		const calls = stream.summary().toolCalls;
		expect(calls).toHaveLength(16);
		expect(calls.map((call) => call.id)).toEqual(
			Array.from({ length: 16 }, (_, index) => `c${index}`)
		);
	});

	it('given call indexes at and past the limit, when pushed, then 1023 is kept and 1024 and 5000 are dropped', () => {
		for (const [index, kept] of [
			[1023, true],
			[1024, false],
			[5000, false]
		] as const) {
			const stream = reader();
			stream.push(toolDelta(index, { id: 'x', name: 'lookup', arguments: '{}' }));
			expect(stream.summary().toolCalls.length === 1).toBe(kept);
		}
	});

	it('given entries with no id, name or arguments, when summarised, then the empty call is dropped', () => {
		const stream = reader();
		stream.push(toolDelta(0, {}));
		stream.push(toolDelta(1, { id: 'x', name: 'lookup' }));
		expect(stream.summary().toolCalls).toEqual([{ id: 'x', name: 'lookup', arguments: '' }]);
	});

	it('given non array and junk tool_calls values, when pushed, then they are ignored', () => {
		const stream = reader();
		for (const value of ['x', 5, {}, [null, 1, 'a', []], [{ index: 0, function: 'bad' }]]) {
			stream.push(chunk({ tool_calls: value }));
		}
		expect(stream.summary().toolCalls).toEqual([]);
	});
});

describe('createOpenAIStreamReader limits and prototype names', () => {
	it('given output exactly at the cap and one more character, when pushed, then only the step over the cap is flagged', () => {
		const stream = reader({ maxOutputChars: 10 });
		expect(stream.push(chunk({ content: '12345' })).overLimit).toBe(false);
		expect(stream.push(chunk({ content: '67890' })).overLimit).toBe(false);
		expect(stream.push(chunk({ content: 'x' })).overLimit).toBe(true);
	});

	it('given tool arguments and text together, when pushed, then both count against the cap', () => {
		const stream = reader({ maxOutputChars: 10 });
		expect(stream.push(chunk({ content: '12345' })).overLimit).toBe(false);
		expect(stream.push(toolDelta(0, { id: 'a', name: 'n', arguments: '123456' })).overLimit).toBe(
			true
		);
	});

	it('given __proto__ and constructor keys in chunks and tool arguments, when pushed, then nothing is polluted and content comes only from the real field', () => {
		const stream = reader();
		const hostile = stream.push(
			'{"choices":[{"delta":{"__proto__":{"content":"evil"},"content":"real"}}],"__proto__":{"polluted":true}}'
		);
		expect(hostile.text).toBe('real');
		stream.push(
			'{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"__proto__","function":{"name":"constructor","arguments":"{\\"__proto__\\":{\\"polluted\\":true}}"}}]}}]}'
		);
		stream.push(
			'{"choices":[{"delta":{"tool_calls":[{"index":"__proto__","id":"x","function":{"name":"y","arguments":"{}"}}]}}]}'
		);
		const calls = stream.summary().toolCalls;
		expect(calls[0]).toEqual({
			id: '__proto__',
			name: 'constructor',
			arguments: '{"__proto__":{"polluted":true}}'
		});
		expect(calls).toHaveLength(1);
		expect(({} as Record<string, unknown>).polluted).toBeUndefined();
		expect(Object.getPrototypeOf(stream.summary())).toBe(Object.prototype);
	});

	it('given a hostile delta with only an own __proto__ key, when pushed, then no text appears', () => {
		const stream = reader();
		expect(stream.push('{"choices":[{"delta":{"__proto__":{"content":"evil"}}}]}').text).toBe('');
	});

	it('given the same chunks twice, when read by two readers, then the summaries are equal', () => {
		const chunks = [
			chunk({ content: 'a' }),
			toolDelta(0, { id: 'a', name: 'n', arguments: '{}' }),
			'broken',
			JSON.stringify({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 2 } })
		];
		const run = () => {
			const stream = reader();
			for (const data of chunks) stream.push(data);
			return stream.summary();
		};
		expect(run()).toEqual(run());
	});

	it('given thirty thousand argument fragments for one call, when pushed, then the call is assembled whole', () => {
		const stream = reader({ maxOutputChars: 1_000_000 });
		stream.push(toolDelta(0, { id: 'a', name: 'n', arguments: '' }));
		for (let index = 0; index < 30_000; index += 1) stream.push(toolDelta(0, { arguments: 'x' }));
		expect(stream.summary().toolCalls[0].arguments).toHaveLength(30_000);
	});
});
