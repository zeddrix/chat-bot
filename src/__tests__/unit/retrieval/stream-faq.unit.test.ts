import { afterAll, describe, expect, it, vi } from 'vitest';
import type { ProviderStreamEvent } from '../../../lib/providers/types.js';
import { createMemoryAnswerCache } from '../../../lib/retrieval/answer-cache.js';
import { createFaqMatcher } from '../../../lib/retrieval/faq.js';
import { withAnswerCacheStream } from '../../../lib/retrieval/stream-cache.js';
import { withFaqShortCircuitStream } from '../../../lib/retrieval/stream-faq.js';
import type { FaqEvent } from '../../../lib/retrieval/types.js';
import { textDelta, until } from '../core/stream-harness.js';
import {
	drain,
	finish,
	request,
	scripted,
	settle,
	settleAll,
	textOfEvents,
	typesOfEvents,
	unhandled,
	upstream
} from './stream-cache-harness.js';

const guard = unhandled();
afterAll(() => {
	guard.stop();
});

const ENTRIES = [
	{
		id: 'cancel',
		question: 'How do I cancel my subscription?',
		answer: 'Open Billing and press Cancel.'
	},
	{
		id: 'hours',
		question: 'What are your opening hours?',
		answer: 'We are open nine to five.',
		aliases: ['when are you open']
	}
];

function rig(options: { onEvent?: (event: FaqEvent) => void | Promise<void> } = {}) {
	const up = upstream();
	const events: FaqEvent[] = [];
	const wrapped = withFaqShortCircuitStream(up.generateStream, createFaqMatcher(ENTRIES), {
		onEvent: (event) => {
			events.push(event);
			return options.onEvent?.(event);
		}
	});
	return { ...up, events, wrapped };
}

describe('withFaqShortCircuitStream creation', () => {
	it.each([
		[
			'a generateStream that is not a function',
			() => withFaqShortCircuitStream(7 as never, () => null)
		],
		[
			'a matcher that is not a function',
			() => withFaqShortCircuitStream(() => scripted([]), 'x' as never)
		]
	])('given %s, when the wrapper is created, then it throws a TypeError', (_name, make) => {
		expect(make).toThrow(TypeError);
	});

	it('given valid arguments, when the wrapper is created, then nothing runs until the stream is read', async () => {
		const matcher = vi.fn(() => null);
		const up = upstream();
		const wrapped = withFaqShortCircuitStream(up.generateStream, matcher);

		const iterator = wrapped(request());
		await iterator.return?.();

		expect(matcher).not.toHaveBeenCalled();
		expect(up.calls).toHaveLength(0);
	});
});

describe('withFaqShortCircuitStream hit and miss', () => {
	it('given a question that matches an entry, when it streams, then exactly one delta with the answer and one done come out, the provider is not called and the event is faq with id and score', async () => {
		const faq = rig();

		const events = await drain(faq.wrapped(request({}, 'How do I cancel my subscription?')));

		expect(events).toHaveLength(2);
		expect(events[0]).toStrictEqual({ type: 'delta', text: 'Open Billing and press Cancel.' });
		const done = events[1];
		expect(done?.type).toBe('done');
		if (done?.type !== 'done') return;
		expect(typeof done.provider).toBe('string');
		expect(typeof done.model).toBe('string');
		expect('requests' in done).toBe(false);
		expect(faq.calls).toHaveLength(0);
		expect(faq.events).toStrictEqual([{ kind: 'faq', id: 'cancel', score: 1 }]);
	});

	it('given an alias and a fuzzy rewording, when they stream, then the matcher decides exactly as it does for generate', async () => {
		const faq = rig();

		const alias = await drain(faq.wrapped(request({}, 'When are you open?')));
		const fuzzy = await drain(faq.wrapped(request({}, 'how do i cancel my subscription please')));

		expect(textOfEvents(alias)).toBe('We are open nine to five.');
		expect(textOfEvents(fuzzy)).toBe('Open Billing and press Cancel.');
		expect(faq.calls).toHaveLength(0);
	});

	it('given a question without a match, when it streams, then the provider events pass through unchanged and the event is miss', async () => {
		const faq = rig();
		const all = drain(faq.wrapped(request({}, 'Do you sell guitars?')));
		await faq.started(1);
		finish(faq.calls[0], ['No, ', 'sorry.']);
		faq.calls[0].stream.end();

		const events = await all;

		expect(typesOfEvents(events)).toStrictEqual(['delta', 'delta', 'done']);
		expect(textOfEvents(events)).toBe('No, sorry.');
		expect(faq.events).toStrictEqual([{ kind: 'miss' }]);
	});

	it('given a miss, when the same input is given, then the provider receives that very input object', async () => {
		const faq = rig();
		const given = request({}, 'Do you sell guitars?');
		const all = drain(faq.wrapped(given));
		await faq.started(1);
		finish(faq.calls[0], ['no']);
		await all;

		expect(faq.calls[0].input).toBe(given);
	});

	it('given a matcher that throws, when a question streams, then the event is error and the provider answers', async () => {
		const events: FaqEvent[] = [];
		const up = upstream();
		const wrapped = withFaqShortCircuitStream(
			up.generateStream,
			() => {
				throw new Error('matcher broke');
			},
			{ onEvent: (event) => void events.push(event) }
		);
		const all = drain(wrapped(request()));
		await up.started(1);
		finish(up.calls[0], ['fallback']);

		expect(textOfEvents(await all)).toBe('fallback');
		expect(events).toStrictEqual([{ kind: 'error' }]);
	});

	it('given an onEvent that throws or rejects, when a hit and a miss stream, then both still answer and nothing is unhandled', async () => {
		let count = 0;
		const up = upstream();
		const wrapped = withFaqShortCircuitStream(up.generateStream, createFaqMatcher(ENTRIES), {
			onEvent: () => {
				count += 1;
				if (count === 1) throw new Error('sync');
				return Promise.reject(new Error('async'));
			}
		});

		const hit = await drain(wrapped(request({}, 'What are your opening hours?')));
		const miss = drain(wrapped(request({}, 'Unrelated zebra question')));
		await up.started(1);
		finish(up.calls[0], ['ok']);

		expect(textOfEvents(hit)).toBe('We are open nine to five.');
		expect(textOfEvents(await miss)).toBe('ok');
		await until(() => count === 2);
		expect(guard.seen).toStrictEqual([]);
	});

	it('given the matcher, when a question streams, then it receives the user message', async () => {
		const matcher = vi.fn(() => null);
		const up = upstream();
		const all = drain(withFaqShortCircuitStream(up.generateStream, matcher)(request({}, 'Hello?')));
		await up.started(1);
		finish(up.calls[0], ['hi']);
		await all;

		expect(matcher).toHaveBeenCalledWith('Hello?');
	});

	it('given a provider that fails, when a miss streams, then the consumer gets the same error', async () => {
		const faq = rig();
		const boom = new Error('provider down');
		const all = settle(drain(faq.wrapped(request({}, 'Do you sell guitars?'))));
		await faq.started(1);
		faq.calls[0].stream.push(textDelta('par'));
		faq.calls[0].stream.fail(boom);

		expect(await all).toStrictEqual({ ok: false, error: boom });
	});

	it('given a miss that is closed while the provider is silent, when return is called, then it resolves at once, the pending read ends and the provider iterator is returned once', async () => {
		const faq = rig();
		const iterator = faq.wrapped(request({}, 'Do you sell guitars?'));
		const pending = iterator.next();
		await faq.started(1);

		const closed = await iterator.return?.();
		const read = await pending;
		await iterator.return?.();
		await until(() => faq.calls[0].stream.returned >= 1);

		expect(closed?.done).toBe(true);
		expect(read.done).toBe(true);
		expect(faq.calls[0].stream.returned).toBe(1);
	});

	it('given a miss that is closed before the provider function resolves, when it resolves later, then the late iterator is returned and no event is forwarded', async () => {
		let release: (value: AsyncIterable<ProviderStreamEvent>) => void = () => undefined;
		const late = scripted(['ghost']);
		const returned = vi.fn();
		const iterable: AsyncIterable<ProviderStreamEvent> = {
			[Symbol.asyncIterator]() {
				const inner = late[Symbol.asyncIterator]();
				return {
					next: () => inner.next(),
					return: () => {
						returned();
						return Promise.resolve({ done: true as const, value: undefined });
					}
				};
			}
		};
		const wrapped = withFaqShortCircuitStream(
			() =>
				new Promise<AsyncIterable<ProviderStreamEvent>>((resolve) => {
					release = resolve;
				}),
			() => null
		);
		const iterator = wrapped(request());
		const pending = iterator.next();
		await until(() => true);

		await iterator.return?.();
		release(iterable);
		await until(() => returned.mock.calls.length === 1);

		expect((await pending).done).toBe(true);
		expect(returned).toHaveBeenCalledTimes(1);
	});

	it('given a provider that has sent one event, when the consumer returns between events, then the provider is returned exactly once', async () => {
		let returns = 0;
		let reads = 0;
		const iterable: AsyncIterable<ProviderStreamEvent> = {
			[Symbol.asyncIterator]: () => ({
				next: () => {
					reads += 1;
					return reads === 1
						? Promise.resolve({ done: false as const, value: textDelta('x') })
						: new Promise<IteratorResult<ProviderStreamEvent>>(() => undefined);
				},
				return: () => {
					returns += 1;
					return Promise.resolve({ done: true as const, value: undefined });
				}
			})
		};
		const iterator = withFaqShortCircuitStream(
			() => iterable,
			() => null
		)(request());
		const first = await iterator.next();

		await iterator.return?.();
		await settleAll();

		expect(first.done).toBe(false);
		expect(returns).toBe(1);
	});

	it('given a hit that is read twice after the end, when next is called again, then it stays done', async () => {
		const faq = rig();
		const iterator = faq.wrapped(request({}, 'What are your opening hours?'));

		await iterator.next();
		await iterator.next();

		expect((await iterator.next()).done).toBe(true);
		expect((await iterator.next()).done).toBe(true);
	});
});

describe('withFaqShortCircuitStream in front of withAnswerCacheStream', () => {
	function composed() {
		const up = upstream();
		const cache = createMemoryAnswerCache();
		const cacheEvents: string[] = [];
		const faqEvents: string[] = [];
		const cached = withAnswerCacheStream(up.generateStream, {
			cache,
			ttlMs: 60_000,
			corpusVersion: 'v1',
			onEvent: (event) => void cacheEvents.push(event.kind)
		});
		const wrapped = withFaqShortCircuitStream(cached, createFaqMatcher(ENTRIES), {
			onEvent: (event) => void faqEvents.push(event.kind)
		});
		return { ...up, cache, cacheEvents, faqEvents, wrapped };
	}

	it('given the composition, when a FAQ question streams, then neither the cache nor the provider is touched', async () => {
		const stack = composed();

		const events = await drain(stack.wrapped(request({}, 'What are your opening hours?')));

		expect(textOfEvents(events)).toBe('We are open nine to five.');
		expect(stack.cacheEvents).toStrictEqual([]);
		expect(stack.calls).toHaveLength(0);
		expect(stack.cache.size()).toBe(0);
	});

	it('given the composition, when an unmatched question streams twice, then the first goes to the provider and is stored and the second is a cache hit', async () => {
		const stack = composed();
		const first = drain(stack.wrapped(request({}, 'Do you sell guitars?')));
		await stack.started(1);
		finish(stack.calls[0], ['No.']);
		await first;

		const second = await drain(stack.wrapped(request({}, 'Do you sell guitars?')));

		expect(textOfEvents(second)).toBe('No.');
		expect(stack.calls).toHaveLength(1);
		expect(stack.faqEvents).toStrictEqual(['miss', 'miss']);
		expect(stack.cacheEvents).toStrictEqual(['miss', 'stored', 'hit']);
	});

	it('given the composition, when a consumer leaves a miss early, then the provider is returned once and nothing is stored', async () => {
		const stack = composed();
		const iterator = stack.wrapped(request({}, 'Do you sell guitars?'));
		const first = iterator.next();
		await stack.started(1);
		stack.calls[0].stream.push(textDelta('half'));
		await first;

		await iterator.return?.();
		await until(() => stack.calls[0].stream.returned >= 1);

		expect(stack.calls[0].stream.returned).toBe(1);
		expect(stack.cache.size()).toBe(0);
	});
});
