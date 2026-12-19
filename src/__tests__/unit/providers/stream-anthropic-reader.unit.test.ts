import { describe, expect, it } from 'vitest';
import {
	createAnthropicStreamReader,
	type AnthropicStreamReader,
	type AnthropicStreamReaderOptions,
	type AnthropicStreamStep,
	type AnthropicStreamSummary
} from '../../../lib/providers/anthropic-stream.js';
import {
	MESSAGE_STOP,
	PING,
	blockStop,
	errorEvent,
	jsonDelta,
	messageDelta,
	messageStart,
	textDelta,
	textStart,
	toolStart
} from './anthropic-stream-harness.js';

function reader(options: Partial<AnthropicStreamReaderOptions> = {}): AnthropicStreamReader {
	return createAnthropicStreamReader({
		withTools: options.withTools ?? false,
		maxOutputChars: options.maxOutputChars ?? 64_000
	});
}

function feed(
	target: AnthropicStreamReader,
	events: ReadonlyArray<unknown>
): AnthropicStreamStep[] {
	return events.map((item) => target.push(item));
}

function summaryOf(target: AnthropicStreamReader): AnthropicStreamSummary {
	return target.summary();
}

describe('anthropic stream reader text', () => {
	it('given text deltas inside blocks, when pushed, then each delta yields its text and the block frames yield nothing', () => {
		const target = reader();
		const steps = feed(target, [
			messageStart(),
			textStart(0),
			textDelta(0, 'Hel'),
			textDelta(0, 'lo'),
			blockStop(0),
			PING
		]);

		expect(steps.map((step) => step.text)).toEqual(['', '', 'Hel', 'lo', '', '']);
		expect(steps.map((step) => step.parsed)).toEqual([false, false, true, true, false, false]);
		expect(steps.every((step) => !step.failed && !step.overLimit && !step.done)).toBe(true);
	});

	it('given empty text, thinking, signature and citation deltas, when pushed, then no text is produced and the first chunk timer is not cleared', () => {
		const target = reader();
		const frames = [
			textDelta(0, ''),
			{
				type: 'content_block_delta',
				index: 0,
				delta: { type: 'thinking_delta', thinking: 'secret plan' }
			},
			{
				type: 'content_block_delta',
				index: 0,
				delta: { type: 'signature_delta', signature: 'sig' }
			},
			{ type: 'content_block_delta', index: 0, delta: { type: 'citations_delta', citation: {} } },
			{ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 42 } },
			{ type: 'content_block_delta', index: 0, delta: null },
			{ type: 'content_block_delta', index: 0 }
		];
		const steps = feed(target, frames);

		expect(steps.every((step) => step.text === '' && !step.parsed)).toBe(true);
		expect(target.summary().outputChars).toBe(0);
	});

	it('given a text block that starts with text, when pushed, then that text counts as a delta', () => {
		const target = reader();
		const step = target.push({
			type: 'content_block_start',
			index: 0,
			content_block: { type: 'text', text: 'Hi' }
		});

		expect(step.text).toBe('Hi');
		expect(step.parsed).toBe(true);
		expect(target.summary().outputChars).toBe(2);
	});

	it('given a stop event, when pushed, then the step is done and the summary says stopped and finished', () => {
		const target = reader();
		feed(target, [messageStart(), textDelta(0, 'a')]);
		expect(target.summary()).toMatchObject({ stopped: false, finished: false });
		const step = target.push(MESSAGE_STOP);

		expect(step.done).toBe(true);
		expect(target.summary()).toMatchObject({ stopped: true, finished: true });
	});
});

describe('anthropic stream reader usage and stop details', () => {
	it('given usage in the start and delta messages, when pushed, then the latest finite counts win and only the delta clears the first chunk timer', () => {
		const target = reader();
		const start = target.push(messageStart({ input: 120, output: 1 }));
		const mid = target.push(messageDelta({ stopReason: null, output: 5 }));
		const last = target.push(messageDelta({ output: 9, input: 130 }));

		expect(start.parsed).toBe(false);
		expect(mid.parsed).toBe(true);
		expect(last.parsed).toBe(true);
		expect(target.summary()).toMatchObject({ inputTokens: 130, outputTokens: 9 });
	});

	it('given counts that are not finite numbers, when pushed, then they are ignored', () => {
		const target = reader();
		feed(target, [
			{ type: 'message_start', message: { usage: { input_tokens: '5', output_tokens: null } } },
			{
				type: 'message_delta',
				delta: {},
				usage: { output_tokens: Number.NaN, input_tokens: Infinity }
			},
			{ type: 'message_delta', delta: {}, usage: 'many' }
		]);
		const summary = target.summary();

		expect(summary.inputTokens).toBeUndefined();
		expect(summary.outputTokens).toBeUndefined();
	});

	it('given the served model in the start message, when pushed, then the summary names it and a non string model is ignored', () => {
		const named = reader();
		named.push(messageStart({ model: 'claude-fallback-1' }));
		const bad = reader();
		bad.push({ type: 'message_start', message: { model: 7 } });

		expect(named.summary().model).toBe('claude-fallback-1');
		expect(bad.summary().model).toBeUndefined();
	});

	it('given a stop reason with a refusal category, when pushed, then both are captured and an overlong or non string category is dropped', () => {
		const refused = reader();
		refused.push(messageDelta({ stopReason: 'refusal', category: 'cyber' }));
		const long = reader();
		long.push(messageDelta({ stopReason: 'refusal', category: 'x'.repeat(65) }));
		const typed = reader();
		typed.push({
			type: 'message_delta',
			delta: { stop_reason: 'refusal', stop_details: { category: 7 } },
			usage: {}
		});
		const edge = reader();
		edge.push(messageDelta({ stopReason: 'refusal', category: 'y'.repeat(64) }));

		expect(refused.summary()).toMatchObject({
			stopReason: 'refusal',
			refusalCategory: 'cyber',
			finished: true
		});
		expect(long.summary().stopReason).toBe('refusal');
		expect(long.summary().refusalCategory).toBeUndefined();
		expect(typed.summary().refusalCategory).toBeUndefined();
		expect(edge.summary().refusalCategory).toBe('y'.repeat(64));
	});

	it('given a delta with a null stop reason, when pushed, then the stream is not finished', () => {
		const target = reader();
		target.push(messageDelta({ stopReason: null, output: 3 }));

		expect(target.summary().finished).toBe(false);
		expect(target.summary().stopReason).toBeUndefined();
	});
});

describe('anthropic stream reader tool use', () => {
	it('given a tool block with split JSON, when pushed, then the arguments are the concatenated fragments and the block start clears the first chunk timer', () => {
		const target = reader({ withTools: true });
		const start = target.push(toolStart(1, 'toolu_1', 'find_song'));
		feed(target, [
			jsonDelta(1, '{"que'),
			jsonDelta(1, 'ry":"se'),
			jsonDelta(1, 'ven"}'),
			blockStop(1)
		]);

		expect(start.parsed).toBe(true);
		expect(target.summary().toolCalls).toEqual([
			{ id: 'toolu_1', name: 'find_song', arguments: '{"query":"seven"}' }
		]);
		expect(target.summary().outputChars).toBe('{"query":"seven"}'.length);
	});

	it('given a tool block without input fragments, when summarised, then the arguments are an empty object', () => {
		const target = reader({ withTools: true });
		feed(target, [toolStart(0, 'toolu_1', 'ping_tool'), jsonDelta(0, ''), blockStop(0)]);

		expect(target.summary().toolCalls).toEqual([
			{ id: 'toolu_1', name: 'ping_tool', arguments: '{}' }
		]);
	});

	it('given blocks that arrive out of order, when summarised, then calls are sorted by block index', () => {
		const target = reader({ withTools: true });
		feed(target, [
			toolStart(5, 'b', 'second'),
			toolStart(2, 'a', 'first'),
			jsonDelta(5, '{"n":2}'),
			jsonDelta(2, '{"n":1}')
		]);

		expect(target.summary().toolCalls.map((call) => call.name)).toEqual(['first', 'second']);
	});

	it('given tools were not sent, when tool blocks arrive, then they are ignored and counted nowhere', () => {
		const target = reader({ withTools: false });
		const steps = feed(target, [toolStart(0, 'toolu_1', 'find_song'), jsonDelta(0, '{"a":1}')]);

		expect(steps.every((step) => !step.parsed)).toBe(true);
		expect(target.summary().toolCalls).toEqual([]);
		expect(target.summary().outputChars).toBe(0);
	});

	it('given fragments for a block that never started or that is not a tool block, when pushed, then they are dropped', () => {
		const target = reader({ withTools: true });
		const steps = feed(target, [
			jsonDelta(3, '{"lost":true}'),
			textStart(0),
			jsonDelta(0, '{"text":"block"}')
		]);

		expect(steps.every((step) => !step.parsed)).toBe(true);
		expect(target.summary().toolCalls).toEqual([]);
	});

	it('given block indexes that are negative, fractional, text, missing or beyond 1023, when started, then the entry is dropped and 1023 is kept', () => {
		const target = reader({ withTools: true });
		for (const index of [-1, 1.5, '0', undefined, null, 1024, Number.MAX_SAFE_INTEGER]) {
			target.push({
				type: 'content_block_start',
				index,
				content_block: { type: 'tool_use', id: 'x', name: 'bad_index', input: {} }
			});
		}
		target.push(toolStart(1023, 'edge', 'edge_tool'));
		target.push(toolStart(0, 'zero', 'zero_tool'));

		expect(target.summary().toolCalls.map((call) => call.name)).toEqual(['zero_tool', 'edge_tool']);
	});

	it('given more than sixteen tool blocks, when pushed, then only the first sixteen are kept', () => {
		const target = reader({ withTools: true });
		for (let index = 0; index < 20; index += 1)
			target.push(toolStart(index, `id_${index}`, `tool_${index}`));

		expect(target.summary().toolCalls).toHaveLength(16);
		expect(target.summary().toolCalls[15].name).toBe('tool_15');
	});

	it('given a repeated start for the same index, when pushed, then the first id and name win and the fragments keep appending', () => {
		const target = reader({ withTools: true });
		feed(target, [
			toolStart(0, 'first', 'alpha'),
			jsonDelta(0, '{"a":'),
			toolStart(0, 'second', 'beta'),
			jsonDelta(0, '1}')
		]);

		expect(target.summary().toolCalls).toEqual([
			{ id: 'first', name: 'alpha', arguments: '{"a":1}' }
		]);
	});

	it('given non string ids, names and fragments, when pushed, then they become empty strings and nothing throws', () => {
		const target = reader({ withTools: true });
		target.push({
			type: 'content_block_start',
			index: 0,
			content_block: { type: 'tool_use', id: 5, name: { x: 1 }, input: {} }
		});
		target.push({
			type: 'content_block_delta',
			index: 0,
			delta: { type: 'input_json_delta', partial_json: 12 }
		});

		expect(target.summary().toolCalls).toEqual([{ id: '', name: '', arguments: '{}' }]);
	});

	it('given prototype names as ids, names and keys, when pushed, then they stay plain data and nothing global changes', () => {
		const target = reader({ withTools: true });
		feed(target, [
			toolStart(0, '__proto__', 'constructor'),
			jsonDelta(0, '{"__proto__":{"polluted":true}}'),
			{ type: 'content_block_start', index: '__proto__', content_block: { type: 'tool_use' } },
			{ __proto__: { type: 'message_start' } }
		]);

		expect(target.summary().toolCalls).toEqual([
			{ id: '__proto__', name: 'constructor', arguments: '{"__proto__":{"polluted":true}}' }
		]);
		expect(({} as Record<string, unknown>).polluted).toBeUndefined();
		expect(Object.keys(target.summary())).not.toContain('polluted');
	});
});

describe('anthropic stream reader hostile input', () => {
	it('given values that are not events, when pushed, then they are counted as malformed and never echoed', () => {
		const target = reader();
		const steps = feed(target, [
			null,
			undefined,
			'plain secret text',
			42,
			[],
			{},
			{ type: 7 },
			{ type: null }
		]);

		expect(steps.every((step) => step.text === '' && !step.parsed && !step.failed)).toBe(true);
		expect(target.malformed).toBe(8);
		expect(target.summary().malformed).toBe(8);
		expect(JSON.stringify(steps)).not.toContain('secret');
	});

	it('given event types the reader does not know, when pushed, then they are ignored without counting', () => {
		const target = reader();
		const steps = feed(target, [
			{ type: 'future_event', payload: 'x' },
			{ type: 'content_block_start', index: 0, content_block: { type: 'server_tool_use' } },
			{ type: 'content_block_start', index: 0 }
		]);

		expect(steps.every((step) => step.text === '' && !step.parsed)).toBe(true);
		expect(target.malformed).toBe(0);
	});

	it('given an error event, when pushed, then the step fails with a known type or unknown and the message is never kept', () => {
		const kinds = [
			'overloaded_error',
			'rate_limit_error',
			'authentication_error',
			'permission_error',
			'invalid_request_error',
			'api_error',
			'weird secret type'
		];
		const seen = kinds.map((kind) => {
			const target = reader();
			const step = target.push(errorEvent(kind, 'secret upstream body'));
			expect(JSON.stringify([step, target.summary()])).not.toContain('secret');
			return step.errorType;
		});

		expect(seen).toEqual([
			'overloaded_error',
			'rate_limit_error',
			'authentication_error',
			'permission_error',
			'invalid_request_error',
			'api_error',
			'unknown'
		]);
		const bare = reader().push({ type: 'error' });
		expect(bare.failed).toBe(true);
		expect(bare.errorType).toBe('unknown');
	});

	it('given text and tool arguments over the output cap, when pushed, then the step that crosses the cap is flagged and exactly at the cap is not', () => {
		const exact = reader({ withTools: true, maxOutputChars: 10 });
		const a = exact.push(textDelta(0, '12345'));
		exact.push(toolStart(1, 'i', 'n'));
		const b = exact.push(jsonDelta(1, '12345'));
		const c = exact.push(jsonDelta(1, '6'));

		expect(a.overLimit).toBe(false);
		expect(b.overLimit).toBe(false);
		expect(c.overLimit).toBe(true);
		expect(exact.summary().outputChars).toBe(11);
	});

	it('given the same events fed to two readers, when summarised, then the results are equal and the readers share no state', () => {
		const events = [
			messageStart({ input: 3 }),
			textDelta(0, 'abc'),
			toolStart(1, 'i', 'n'),
			jsonDelta(1, '{"a":1}'),
			messageDelta({ stopReason: 'tool_use', output: 4 }),
			MESSAGE_STOP
		];
		const first = reader({ withTools: true });
		const second = reader({ withTools: true });
		feed(first, events);
		const before = JSON.stringify(first.summary());
		feed(second, events);

		expect(JSON.stringify(second.summary())).toBe(before);
		expect(JSON.stringify(first.summary())).toBe(before);
		expect(summaryOf(reader({ withTools: true })).toolCalls).toEqual([]);
	});
});
