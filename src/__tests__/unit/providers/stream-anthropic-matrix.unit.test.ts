import { getEventListeners } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GenerateInput } from '../../../lib/core/types.js';
import { anthropic } from '../../../lib/providers/anthropic.js';
import { chainProviders } from '../../../lib/providers/chain.js';
import { ProviderError } from '../../../lib/providers/errors.js';
import { generateWithProviderStream } from '../../../lib/providers/generate.js';
import { withHealthCheck } from '../../../lib/providers/health.js';
import type {
	AnthropicOptions,
	ChatProvider,
	ProviderEvent,
	ProviderRequest,
	ProviderStreamEvent
} from '../../../lib/providers/types.js';
import { collect, text } from './stream-harness.js';
import {
	MESSAGE_STOP,
	PING,
	controlledStream,
	errorEvent,
	fakeClient,
	messageDelta,
	messageStart,
	textDelta,
	textStart,
	toolTurn,
	turn,
	type FakeStream,
	type FakeStreamState,
	type Reply
} from './anthropic-stream-harness.js';

vi.setConfig({ testTimeout: 60_000 });

const REQUEST: ProviderRequest = { messages: [{ role: 'user', content: 'Hello there' }] };

function make(
	script: (index: number) => Reply | Promise<Reply>,
	options: Partial<AnthropicOptions> = {}
) {
	const fake = fakeClient((_, index) => script(index));
	const sink: ProviderEvent[] = [];
	const provider = anthropic({
		client: fake.client,
		onEvent: (item) => void sink.push(item),
		...options
	});
	return { ...fake, provider, sink };
}

beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
});

async function tick(ms: number): Promise<void> {
	await vi.advanceTimersByTimeAsync(ms);
}

describe('anthropic stream re-entry and overlap', () => {
	it('given several next calls issued without waiting, when they settle, then they resolve in order with no duplicate or lost event and one request', async () => {
		const live = controlledStream(turn(['a', 'b']));
		const { provider, calls } = make(() => live);
		const iterator = provider.stream!(REQUEST)[Symbol.asyncIterator]();
		const results = await Promise.all([
			iterator.next(),
			iterator.next(),
			iterator.next(),
			iterator.next(),
			iterator.next()
		]);

		expect(results.map((item) => (item.done ? 'end' : item.value.type))).toEqual([
			'delta',
			'delta',
			'done',
			'end',
			'end'
		]);
		expect(
			results.slice(0, 2).map((item) => (item.done ? '' : (item.value as { text: string }).text))
		).toEqual(['a', 'b']);
		expect(calls).toHaveLength(1);
		const state: FakeStreamState = live.state;
		expect(state.returns).toBe(1);
		expect(state.nexts).toBe(7);
	});

	it('given a return issued while a read is pending, when the next event arrives, then the pending read resolves first and the return then closes the stream once', async () => {
		const live = controlledStream([messageStart(), textStart(0)], { end: 'stall' });
		const { provider } = make(() => live, { timeoutMs: 600_000 });
		const iterator = provider.stream!(REQUEST)[Symbol.asyncIterator]();
		const pending = iterator.next();
		await tick(0);
		const closing = iterator.return?.();
		await tick(0);
		expect(live.state.returns).toBe(0);
		live.push(textDelta(0, 'x'));
		const first = await pending;
		await closing;

		expect(first).toEqual({ done: false, value: { type: 'delta', text: 'x' } });
		expect(live.state.returns).toBe(1);
		expect(vi.getTimerCount()).toBe(0);
		expect(await iterator.next()).toEqual({ done: true, value: undefined });
	});

	it('given a return issued while a read is pending and the caller aborts, when the abort fires, then the read rejects and the stream is closed once', async () => {
		const controller = new AbortController();
		const live = controlledStream([messageStart()], { end: 'stall' });
		const { provider } = make(() => live, { timeoutMs: 600_000 });
		const iterator = provider.stream!({ ...REQUEST, signal: controller.signal })[
			Symbol.asyncIterator
		]();
		const pending = iterator.next().catch((error: ProviderError) => error);
		await tick(0);
		const closing = iterator.return?.();
		controller.abort();
		const outcome = await pending;
		await closing;

		expect(outcome).toBeInstanceOf(ProviderError);
		expect((outcome as ProviderError).code).toBe('ABORTED');
		expect(live.state.returns).toBe(1);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('given repeated returns and pulls after the end, when they happen, then each is idempotent and no extra request is made', async () => {
		const live = controlledStream(turn(['a']));
		const { provider, calls, sink } = make(() => live);
		const iterator = provider.stream!(REQUEST)[Symbol.asyncIterator]();
		while (!(await iterator.next()).done) continue;
		await iterator.return?.();
		await iterator.return?.();

		expect(await iterator.next()).toEqual({ done: true, value: undefined });
		expect(calls).toHaveLength(1);
		expect(live.state.returns).toBe(1);
		expect(sink).toHaveLength(1);
	});

	it('given a stream that threw, when it is pulled again, then it is finished and the error is not repeated', async () => {
		const live = controlledStream([messageStart(), errorEvent('api_error')]);
		const { provider } = make(() => live);
		const iterator = provider.stream!(REQUEST)[Symbol.asyncIterator]();
		await expect(iterator.next()).rejects.toMatchObject({ code: 'UNAVAILABLE' });

		expect(await iterator.next()).toEqual({ done: true, value: undefined });
		expect(live.state.returns).toBe(1);
	});

	it('given an event sink that starts another stream on the same provider, when the first stream reports, then both complete independently', async () => {
		const inner: Array<Promise<{ events: ProviderStreamEvent[]; error?: ProviderError }>> = [];
		let started = false;
		const fake = fakeClient((_, index) => controlledStream(turn([`stream ${index}`])));
		const provider: ChatProvider = anthropic({
			client: fake.client,
			onEvent: () => {
				if (started) return;
				started = true;
				inner.push(collect(provider.stream!(REQUEST)));
			}
		});
		const outer = await collect(provider.stream!(REQUEST));
		const nested = await inner[0];

		expect(outer.error).toBeUndefined();
		expect(nested.error).toBeUndefined();
		expect(text(outer.events)).toBe('stream 0');
		expect(text(nested.events)).toBe('stream 1');
	});

	it('given two streams interleaved on one provider, when one is aborted, then the other still completes and each stream is closed once', async () => {
		const controller = new AbortController();
		const a = controlledStream([messageStart(), textStart(0)], { end: 'stall' });
		const b = controlledStream([messageStart(), textStart(0)], { end: 'stall' });
		const { provider } = make((index) => (index === 0 ? a : b), { timeoutMs: 600_000 });
		const first = collect(provider.stream!({ ...REQUEST, signal: controller.signal }));
		const second = collect(provider.stream!(REQUEST));
		await tick(0);
		a.push(textDelta(0, 'one'));
		b.push(textDelta(0, 'two'));
		await tick(0);
		controller.abort();
		b.push(messageDelta({ output: 1 }));
		b.push(MESSAGE_STOP);
		const [firstResult, secondResult] = await Promise.all([first, second]);

		expect(firstResult.error?.code).toBe('ABORTED');
		expect(text(firstResult.events)).toBe('one');
		expect(secondResult.error).toBeUndefined();
		expect(text(secondResult.events)).toBe('two');
		expect([a.state.returns, b.state.returns]).toEqual([1, 1]);
	});
});

describe('anthropic stream stale events, ordering and idempotent close', () => {
	it('given events that arrive after the timeout closed the stream, when they are pushed, then they are never delivered', async () => {
		const live = controlledStream([messageStart(), textStart(0), textDelta(0, 'a')], {
			end: 'stall'
		});
		const { provider } = make(() => live, { timeoutMs: 100 });
		const iterator = provider.stream!(REQUEST)[Symbol.asyncIterator]();
		await iterator.next();
		await tick(100);
		live.push(textDelta(0, 'stale'));
		live.push(MESSAGE_STOP);

		await expect(iterator.next()).rejects.toMatchObject({ code: 'TIMEOUT' });
		expect(await iterator.next()).toEqual({ done: true, value: undefined });
		expect(live.state.returns).toBe(1);
	});

	it('given many deltas, tool blocks and usage that arrives last, when streamed, then the order is deltas, tool_calls, usage, done', async () => {
		const parts = Array.from({ length: 50 }, (_, index) => `p${index} `);
		const events = toolTurn([{ id: 'toolu_1', name: 'find_song', input: ['{"query":"x"}'] }], {
			preamble: parts,
			input: 8,
			output: 20
		});
		const { provider } = make(() => controlledStream(events));
		const result = await collect(
			provider.stream!({
				...REQUEST,
				tools: [
					{ name: 'find_song', description: 'd', parameters: { type: 'object', properties: {} } }
				]
			})
		);
		const kinds = result.events.map((item) => item.type);

		expect(text(result.events)).toBe(parts.join(''));
		expect(kinds.slice(0, 50).every((kind) => kind === 'delta')).toBe(true);
		expect(kinds.slice(50)).toEqual(['tool_calls', 'usage', 'done']);
	});

	it('given a timer trip then an abort then a return in quick succession, when they land, then the stream closes once and one attempt event with the first cause is sent', async () => {
		const controller = new AbortController();
		const live = controlledStream([messageStart(), textStart(0), textDelta(0, 'a')], {
			end: 'stall'
		});
		const { provider, sink } = make(() => live, { timeoutMs: 1000 });
		const iterator = provider.stream!({ ...REQUEST, signal: controller.signal })[
			Symbol.asyncIterator
		]();
		await iterator.next();
		await tick(1000);
		controller.abort();
		await iterator.return?.();

		expect(live.state.returns).toBe(1);
		expect(sink).toHaveLength(1);
		expect(sink[0]).toMatchObject({ outcome: 'timeout', phase: 'total' });
		expect(vi.getTimerCount()).toBe(0);
	});

	const paths: Array<[string, () => FakeStream, Partial<AnthropicOptions>]> = [
		['a normal end', () => controlledStream(turn(['a'])), {}],
		['an error event', () => controlledStream([messageStart(), errorEvent('api_error')]), {}],
		[
			'an SDK read failure',
			() => controlledStream([messageStart()], { end: 'error', error: new Error('read') }),
			{}
		],
		[
			'a refusal',
			() => controlledStream([messageStart(), messageDelta({ stopReason: 'refusal' })]),
			{}
		],
		['a truncated stream', () => controlledStream([messageStart(), PING]), {}],
		[
			'the output cap',
			() =>
				controlledStream([messageStart(), textStart(0), textDelta(0, 'abcdef')], { end: 'stall' }),
			{ maxOutputChars: 3 }
		],
		[
			'the total timer',
			() => controlledStream([messageStart()], { end: 'stall' }),
			{ timeoutMs: 100 }
		],
		[
			'the first chunk timer',
			() => controlledStream([messageStart()], { end: 'stall' }),
			{ firstByteTimeoutMs: 100 }
		],
		[
			'the idle timer',
			() => controlledStream([messageStart(), textDelta(0, 'a')], { end: 'stall' }),
			{ idleTimeoutMs: 100 }
		]
	];

	it.each(paths)(
		'given %s, when the stream ends, then the stream is closed exactly once, one attempt event is sent and nothing is left running',
		async (_label, build, options) => {
			const live = build();
			const { provider, sink } = make(() => live, options);
			const running = collect(provider.stream!(REQUEST));
			await tick(1000);
			await running;

			expect(live.state.returns).toBe(1);
			expect(sink).toHaveLength(1);
			expect(vi.getTimerCount()).toBe(0);
		}
	);

	it('given a consumer that breaks out of the loop early, when the loop exits, then the stream is closed exactly once with one aborted attempt event', async () => {
		const live = controlledStream(turn(['a', 'b', 'c']));
		const { provider, sink } = make(() => live);
		for await (const item of provider.stream!(REQUEST)) {
			if (item.type === 'delta') break;
		}

		expect(live.state.returns).toBe(1);
		expect(sink.map((item) => item.outcome)).toEqual(['aborted']);
		expect(vi.getTimerCount()).toBe(0);
	});
});

describe('anthropic stream inside chains and wrappers', () => {
	function fallback(name: string, answer = 'fallback answer'): ChatProvider {
		return {
			name,
			generate: vi.fn(async () => ({ text: answer, provider: name, model: 'm1' })),
			stream: vi.fn(async function* (): AsyncGenerator<ProviderStreamEvent> {
				yield { type: 'delta', text: answer };
				yield { type: 'done', provider: name, model: 'm1' };
			})
		};
	}

	it('given an overloaded stream that fails before any event, when chained, then the next member answers and the failed stream was closed once', async () => {
		const live = controlledStream([messageStart(), errorEvent('overloaded_error')]);
		const next = fallback('groq');
		const chain = chainProviders([make(() => live).provider, next]);
		const result = await collect(chain.stream!(REQUEST));

		expect(result.error).toBeUndefined();
		expect(text(result.events)).toBe('fallback answer');
		expect(live.state.returns).toBe(1);
	});

	it('given a rate limited request, when chained, then the next member answers', async () => {
		const limited = Object.assign(new Error('429'), { status: 429, name: 'APIError' });
		const failing = make(() => limited);
		const chain = chainProviders([failing.provider, fallback('groq')]);

		expect(text((await collect(chain.stream!(REQUEST))).events)).toBe('fallback answer');
		expect(failing.calls[0].params.stream).toBe(true);
	});

	it('given a failure after the first delta, when chained, then the error is thrown, the delta stays and the next member is never called', async () => {
		const live = controlledStream([
			messageStart(),
			textStart(0),
			textDelta(0, 'half'),
			errorEvent('api_error')
		]);
		const next = fallback('groq');
		const chain = chainProviders([make(() => live).provider, next]);
		const result = await collect(chain.stream!(REQUEST));

		expect(text(result.events)).toBe('half');
		expect(result.error?.code).toBe('UNAVAILABLE');
		expect(next.stream).not.toHaveBeenCalled();
		expect(next.generate).not.toHaveBeenCalled();
	});

	it('given a refusal before any text, when chained, then the chain stops and does not try the next member', async () => {
		const live = controlledStream([
			messageStart(),
			messageDelta({ stopReason: 'refusal', category: 'cyber' })
		]);
		const next = fallback('groq');
		const result = await collect(
			chainProviders([make(() => live).provider, next]).stream!(REQUEST)
		);

		expect(result.error?.code).toBe('REFUSED');
		expect(next.stream).not.toHaveBeenCalled();
	});

	it('given a health check that passes, when wrapped, then the stream is forwarded and a skipped check never touches the SDK', async () => {
		const ok = { check: vi.fn(async () => ({ ok: true, cached: false })) };
		const busy = {
			check: vi.fn(async () => ({ ok: false, reason: 'busy' as const, cached: false }))
		};
		const first = make(() => controlledStream(turn(['healthy'])));
		const second = make(() => controlledStream(turn(['never'])));

		const passing = await collect(withHealthCheck(first.provider, ok).stream!(REQUEST));
		const skipped = await collect(withHealthCheck(second.provider, busy).stream!(REQUEST));

		expect(text(passing.events)).toBe('healthy');
		expect(skipped.error?.code).toBe('SKIPPED');
		expect(second.create).not.toHaveBeenCalled();
	});

	it('given generateWithProviderStream, when it runs an anthropic provider, then it streams with the pipeline signal and system prompt', async () => {
		const controller = new AbortController();
		const { provider, calls } = make(() => controlledStream(turn(['via pipeline'])));
		const input: GenerateInput = {
			messages: [{ role: 'user', content: 'Hello there' }],
			userMessage: 'Hello there',
			history: [],
			documents: [],
			ctx: { userId: 'user-1' },
			signal: controller.signal
		};
		const result = await collect(
			generateWithProviderStream(provider, { system: 'Be brief.' })(input)
		);

		expect(text(result.events)).toBe('via pipeline');
		expect(calls[0].params.stream).toBe(true);
		expect(calls[0].params.system).toEqual([
			{ type: 'text', text: 'Be brief.', cache_control: { type: 'ephemeral' } }
		]);
		expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
	});
});
