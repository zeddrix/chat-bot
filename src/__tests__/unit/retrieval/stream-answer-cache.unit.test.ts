import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GenerateInput } from '../../../lib/core/types.js';
import type { ProviderStreamEvent } from '../../../lib/providers/types.js';
import {
	buildAnswerCacheKey,
	createMemoryAnswerCache
} from '../../../lib/retrieval/answer-cache.js';
import { withAnswerCacheStream } from '../../../lib/retrieval/stream-cache.js';
import {
	deferred,
	doneEvent,
	eventsOf,
	textDelta,
	usageEvent,
	until
} from '../core/stream-harness.js';
import {
	CTX,
	QUESTION,
	cacheRig,
	drain,
	finish,
	kinds,
	request,
	scripted,
	settle,
	textOfEvents,
	typesOfEvents,
	unhandled,
	upstream
} from './stream-cache-harness.js';

const guard = unhandled();
afterEach(() => {
	vi.useRealTimers();
});

async function keyOf(question = QUESTION, corpusVersion = 'v1', extra = {}): Promise<string> {
	return buildAnswerCacheKey({ question, corpusVersion, ...extra });
}

describe('withAnswerCacheStream creation', () => {
	const cache = createMemoryAnswerCache();
	const noop = () => scripted(['x']);

	it.each([
		[
			'a generateStream that is not a function',
			() => withAnswerCacheStream(42 as never, { cache, ttlMs: 1, corpusVersion: 'v' })
		],
		['options that are not an object', () => withAnswerCacheStream(noop, null as never)],
		[
			'a cache without get and set',
			() => withAnswerCacheStream(noop, { cache: {} as never, ttlMs: 1, corpusVersion: 'v' })
		],
		['a ttl of zero', () => withAnswerCacheStream(noop, { cache, ttlMs: 0, corpusVersion: 'v' })],
		[
			'a ttl that is not finite',
			() => withAnswerCacheStream(noop, { cache, ttlMs: Infinity, corpusVersion: 'v' })
		],
		[
			'a corpus version of the wrong type',
			() => withAnswerCacheStream(noop, { cache, ttlMs: 1, corpusVersion: 7 as never })
		]
	])('given %s, when the wrapper is created, then it throws a TypeError', (_name, make) => {
		expect(make).toThrow(TypeError);
	});

	it('given valid arguments, when the wrapper is created, then it returns a function and nothing runs', () => {
		const up = upstream();
		const onEvent = vi.fn();
		const wrapped = withAnswerCacheStream(up.generateStream, {
			cache,
			ttlMs: 1,
			corpusVersion: 'v',
			onEvent
		});

		expect(typeof wrapped).toBe('function');
		expect(up.calls).toHaveLength(0);
		expect(onEvent).not.toHaveBeenCalled();
	});
});

describe('withAnswerCacheStream miss and hit', () => {
	it('given a cold cache, when a question streams, then the provider events pass through in order, the joined text is stored once and the events are miss then stored', async () => {
		const rig = cacheRig();
		const all = drain(rig.wrapped(request()));
		await rig.started(1);
		finish(rig.calls[0], ['Open ', 'billing.'], [usageEvent(5, 7)]);
		rig.calls[0].stream.end();

		const events = await all;

		expect(typesOfEvents(events)).toStrictEqual(['delta', 'delta', 'usage', 'done']);
		expect(textOfEvents(events)).toBe('Open billing.');
		expect(events[2]).toStrictEqual({ type: 'usage', inputTokens: 5, outputTokens: 7 });
		expect(await rig.cache.get(await keyOf())).toBe('Open billing.');
		expect(rig.cache.size()).toBe(1);
		expect(kinds(rig.events)).toStrictEqual(['miss', 'stored']);
	});

	it('given a stored answer, when the same question streams, then exactly one delta with the stored text and one done come out, the provider is not called and the event is hit', async () => {
		const rig = cacheRig();
		const first = drain(rig.wrapped(request()));
		await rig.started(1);
		finish(rig.calls[0], ['Open ', 'billing.']);
		await first;
		rig.events.length = 0;

		const events = await drain(rig.wrapped(request()));

		expect(events).toHaveLength(2);
		expect(events[0]).toStrictEqual({ type: 'delta', text: 'Open billing.' });
		const done = events[1];
		expect(done?.type).toBe('done');
		if (done?.type !== 'done') return;
		expect(typeof done.provider).toBe('string');
		expect(typeof done.model).toBe('string');
		expect('requests' in done).toBe(false);
		expect(rig.calls).toHaveLength(1);
		expect(kinds(rig.events)).toStrictEqual(['hit']);
	});

	it('given a stored answer, when a differently worded but equal question streams, then the normalized key hits', async () => {
		const rig = cacheRig();
		const first = drain(rig.wrapped(request()));
		await rig.started(1);
		finish(rig.calls[0], ['Open billing.']);
		await first;

		const events = await drain(rig.wrapped(request({}, '  HOW do I   cancel??  ')));

		expect(textOfEvents(events)).toBe('Open billing.');
		expect(rig.calls).toHaveLength(1);
	});

	it('given a stored empty string from a custom shouldCache, when it hits, then only done comes out', async () => {
		const rig = cacheRig({ shouldCache: () => true });
		const first = drain(rig.wrapped(request()));
		await rig.started(1);
		rig.calls[0].stream.push(doneEvent());
		await first;

		const events = await drain(rig.wrapped(request()));

		expect(typesOfEvents(events)).toStrictEqual(['done']);
		expect(rig.calls).toHaveLength(1);
	});

	it('given a provider that sends events after done, when streamed, then they are neither forwarded nor stored and the provider iterator is returned', async () => {
		const rig = cacheRig();
		const all = drain(rig.wrapped(request()));
		await rig.started(1);
		const { stream } = rig.calls[0];
		stream.push(textDelta('kept'));
		stream.push(doneEvent());
		stream.push(textDelta(' dropped'));
		stream.end();

		const events = await all;

		expect(textOfEvents(events)).toBe('kept');
		expect(typesOfEvents(events)).toStrictEqual(['delta', 'done']);
		expect(await rig.cache.get(await keyOf())).toBe('kept');
		await until(() => stream.returned === 1);
		expect(stream.returned).toBe(1);
	});

	it('given events of unknown shape from the provider, when streamed, then they pass through untouched and only string deltas build the stored text', async () => {
		const rig = cacheRig();
		const all = drain(rig.wrapped(request()));
		await rig.started(1);
		const odd = [
			{ type: 'mystery' },
			null,
			{ type: 'delta', text: 7 }
		] as unknown as ProviderStreamEvent[];
		for (const event of odd) rig.calls[0].stream.push(event);
		finish(rig.calls[0], ['text']);

		const events = await all;

		expect(events.slice(0, 3)).toStrictEqual(odd);
		expect(await rig.cache.get(await keyOf())).toBe('text');
	});

	it('given a stream that is created but never read, when it is closed, then nothing runs and no event is sent', async () => {
		const rig = cacheRig();

		const iterator = rig.wrapped(request());
		await iterator.return?.();

		expect(rig.calls).toHaveLength(0);
		expect(rig.events).toHaveLength(0);
	});

	it.each([
		['exactly at the limit', 99_999, true],
		['one past the limit', 100_000, false]
	])(
		'given a provider that sends %s events counting done, when it streams, then the stream %s',
		async (_label, extra, accepted) => {
			const cache = createMemoryAnswerCache();
			let returned = 0;
			const flood = async function* () {
				try {
					for (let count = 0; count < extra; count += 1) yield usageEvent(1, 1);
					yield doneEvent();
				} finally {
					returned += 1;
				}
			};
			const wrapped = withAnswerCacheStream(flood, { cache, ttlMs: 60_000, corpusVersion: 'v1' });

			const outcome = await settle(drain(wrapped(request())));

			expect(outcome.ok).toBe(accepted);
			if (!outcome.ok) expect(outcome.error).toBeInstanceOf(RangeError);
			if (outcome.ok) expect(outcome.value).toHaveLength(100_000);
			expect(cache.size()).toBe(0);
			await until(() => returned === 1);
		}
	);

	it('given a long answer, when the provider exceeds the buffer limit, then the stream fails with a RangeError and nothing is stored', async () => {
		const rig = cacheRig();
		const all = settle(drain(rig.wrapped(request())));
		await rig.started(1);
		rig.calls[0].stream.push(textDelta('a'.repeat(262_144)));
		rig.calls[0].stream.push(textDelta('b'));
		finish(rig.calls[0], []);

		const outcome = await all;

		expect(outcome.ok).toBe(false);
		if (outcome.ok) return;
		expect(outcome.error).toBeInstanceOf(RangeError);
		expect(rig.cache.size()).toBe(0);
	});
});

describe('withAnswerCacheStream store conditions', () => {
	it('given a provider that throws after two deltas, when streamed, then the consumer sees the deltas then the same error, nothing is stored and the next question calls the provider again', async () => {
		const rig = cacheRig();
		const boom = new Error('provider down');
		const all = settle(drain(rig.wrapped(request())));
		await rig.started(1);
		rig.calls[0].stream.push(textDelta('par'));
		rig.calls[0].stream.push(textDelta('tial'));
		rig.calls[0].stream.fail(boom);

		const outcome = await all;
		const next = drain(rig.wrapped(request()));
		await rig.started(2);
		finish(rig.calls[1], ['fresh']);

		expect(outcome).toStrictEqual({ ok: false, error: boom });
		expect(textOfEvents(await next)).toBe('fresh');
		expect(rig.calls).toHaveLength(2);
		expect(kinds(rig.events)).toStrictEqual(['miss', 'miss', 'stored']);
	});

	it('given a provider that ends without done, when streamed, then the consumer sees a plain end and nothing is stored', async () => {
		const rig = cacheRig();
		const all = drain(rig.wrapped(request()));
		await rig.started(1);
		rig.calls[0].stream.push(textDelta('cut'));
		rig.calls[0].stream.end();

		const events = await all;

		expect(typesOfEvents(events)).toStrictEqual(['delta']);
		expect(rig.cache.size()).toBe(0);
		expect(kinds(rig.events)).toStrictEqual(['miss']);
	});

	it.each([
		['an empty reply', [] as string[]],
		['a blank reply', ['   ', '\n']]
	])('given %s, when the stream completes, then it is not stored', async (_name, pieces) => {
		const rig = cacheRig();
		const all = drain(rig.wrapped(request()));
		await rig.started(1);
		finish(rig.calls[0], pieces);

		await all;

		expect(rig.cache.size()).toBe(0);
		expect(kinds(rig.events)).toStrictEqual(['miss']);
	});

	it('given shouldCache that returns false, true and throws, when streams complete, then only a strict true stores', async () => {
		for (const [verdict, stored] of [
			[() => false, 0],
			[() => true, 1],
			[() => 'yes' as unknown as boolean, 0],
			[
				() => {
					throw new Error('policy broke');
				},
				0
			]
		] as const) {
			const rig = cacheRig({ shouldCache: verdict });
			const all = drain(rig.wrapped(request()));
			await rig.started(1);
			finish(rig.calls[0], ['answer']);
			await all;
			expect(rig.cache.size()).toBe(stored);
		}
	});

	it('given shouldCache, when a stream with usage and a request count completes, then it receives the input and a result with the joined text and the last usage values', async () => {
		const seen: Array<{ input: GenerateInput; result: unknown }> = [];
		const rig = cacheRig({
			shouldCache: (input, result) => {
				seen.push({ input, result });
				return true;
			}
		});
		const all = drain(rig.wrapped(request()));
		await rig.started(1);
		const { stream } = rig.calls[0];
		stream.push(textDelta('a'));
		stream.push(usageEvent(1, 2));
		stream.push(usageEvent(3, undefined));
		stream.push(textDelta('b'));
		stream.push(usageEvent(undefined, 9));
		stream.push(usageEvent(-4, Number.NaN));
		stream.push({ type: 'done', provider: 'p', model: 'm', requests: 2 });
		await all;

		expect(seen).toHaveLength(1);
		expect(seen[0]?.result).toStrictEqual({
			text: 'ab',
			inputTokens: 3,
			outputTokens: 9,
			requests: 2
		});
		expect(seen[0]?.input.userMessage).toBe(QUESTION);
		expect(seen[0]?.input.ctx).toBe(CTX);
		expect(seen[0]?.input.signal).toBe(rig.calls[0].input.signal);
		expect(seen[0]?.input.onToolEvent).toBe(rig.calls[0].input.onToolEvent);
	});

	it('given a consumer that leaves before done, when the provider finishes later, then nothing is stored and the provider iterator was returned once', async () => {
		const rig = cacheRig();
		const iterator = rig.wrapped(request());
		const first = iterator.next();
		await rig.started(1);
		rig.calls[0].stream.push(textDelta('half'));
		await first;

		await iterator.return?.();
		finish(rig.calls[0], [' rest']);
		await until(() => rig.calls[0].stream.returned >= 1);

		expect(rig.calls[0].stream.returned).toBe(1);
		expect(rig.calls[0].input.signal?.aborted).toBe(true);
		expect(rig.cache.size()).toBe(0);
		expect(kinds(rig.events)).toStrictEqual(['miss']);
	});

	it('given a caller signal that aborts mid stream, when the provider finishes later, then the consumer rejects with the reason and nothing is stored', async () => {
		const rig = cacheRig();
		const controller = new AbortController();
		const reason = new Error('left');
		const iterator = rig.wrapped(request({ signal: controller.signal }));
		const first = iterator.next();
		await rig.started(1);
		rig.calls[0].stream.push(textDelta('half'));
		await first;
		const second = settle(iterator.next());

		controller.abort(reason);
		finish(rig.calls[0], [' rest']);

		expect(await second).toStrictEqual({ ok: false, error: reason });
		expect(rig.cache.size()).toBe(0);
	});

	it('given a cache that fails on set, when the stream completes, then the consumer still gets done and the event is error set', async () => {
		const rig = cacheRig({
			cache: {
				get: () => undefined,
				set: () => Promise.reject(new Error('disk full'))
			}
		});
		const all = drain(rig.wrapped(request()));
		await rig.started(1);
		finish(rig.calls[0], ['answer']);

		const events = await all;

		expect(typesOfEvents(events)).toStrictEqual(['delta', 'done']);
		expect(kinds(rig.events)).toStrictEqual(['miss', 'error:set']);
	});

	it('given a cache that fails on get, when a question streams, then the event is error get then miss and the answer is stored', async () => {
		const stored = new Map<string, string>();
		const rig = cacheRig({
			cache: {
				get: () => {
					throw new Error('read failed');
				},
				set: (key, value) => {
					stored.set(key, value);
				}
			}
		});
		const all = drain(rig.wrapped(request()));
		await rig.started(1);
		finish(rig.calls[0], ['answer']);

		await all;

		expect(kinds(rig.events)).toStrictEqual(['error:get', 'miss', 'stored']);
		expect([...stored.values()]).toStrictEqual(['answer']);
	});

	it('given a cache that returns a non string, when a question streams, then it counts as a miss', async () => {
		const rig = cacheRig({ cache: { get: () => 42 as unknown as string, set: () => undefined } });
		const all = drain(rig.wrapped(request()));
		await rig.started(1);
		finish(rig.calls[0], ['answer']);

		await all;

		expect(kinds(rig.events)).toStrictEqual(['miss', 'stored']);
	});

	it('given an onEvent that throws or returns a rejected promise, when a stream runs, then the stream is unaffected and nothing is unhandled', async () => {
		let calls = 0;
		const rig = cacheRig({
			onEvent: () => {
				calls += 1;
				return calls % 2 === 0
					? Promise.reject(new Error('sink async'))
					: (() => {
							throw new Error('sink sync');
						})();
			}
		});
		const all = drain(rig.wrapped(request()));
		await rig.started(1);
		finish(rig.calls[0], ['answer']);

		expect(textOfEvents(await all)).toBe('answer');
		await until(() => calls >= 2);
		expect(guard.seen).toStrictEqual([]);
	});
});

describe('withAnswerCacheStream keys and bypass', () => {
	it('given a follow up with history, when it streams, then it bypasses the cache and passes the same input object to the provider', async () => {
		const rig = cacheRig();
		const given = request({ history: [{ role: 'user', content: 'earlier' }] });
		const all = drain(rig.wrapped(given));
		await rig.started(1);
		finish(rig.calls[0], ['answer']);

		await all;

		expect(rig.calls[0].input).toBe(given);
		expect(rig.cache.size()).toBe(0);
		expect(kinds(rig.events)).toStrictEqual(['bypass']);
	});

	it('given cacheFollowUps, when a follow up streams, then it is cached', async () => {
		const rig = cacheRig({ cacheFollowUps: true });
		const all = drain(rig.wrapped(request({ history: [{ role: 'user', content: 'earlier' }] })));
		await rig.started(1);
		finish(rig.calls[0], ['answer']);

		await all;

		expect(rig.cache.size()).toBe(1);
	});

	it.each([
		['only punctuation', '?!...'],
		['only an emoji', '\u{1F600}'],
		['only spaces', '   ']
	])(
		'given a question with %s, when it streams, then it bypasses the cache',
		async (_name, question) => {
			const rig = cacheRig();
			const given = request({}, question);
			const all = drain(rig.wrapped(given));
			await rig.started(1);
			finish(rig.calls[0], ['answer']);

			await all;

			expect(rig.calls[0].input).toBe(given);
			expect(kinds(rig.events)).toStrictEqual(['bypass']);
			expect(rig.cache.size()).toBe(0);
		}
	);

	it('given a corpus version function that throws, when a question streams, then the event is error version, the provider answers and nothing is stored', async () => {
		const rig = cacheRig({
			corpusVersion: () => {
				throw new Error('no version');
			}
		});
		const all = drain(rig.wrapped(request()));
		await rig.started(1);
		finish(rig.calls[0], ['answer']);

		expect(textOfEvents(await all)).toBe('answer');
		expect(kinds(rig.events)).toStrictEqual(['error:version']);
		expect(rig.cache.size()).toBe(0);
	});

	it('given an async corpus version, when the version changes, then the old answer is not served', async () => {
		let version = 'v1';
		const rig = cacheRig({ corpusVersion: async () => version });
		const first = drain(rig.wrapped(request()));
		await rig.started(1);
		finish(rig.calls[0], ['old']);
		await first;
		version = 'v2';

		const second = drain(rig.wrapped(request()));
		await rig.started(2);
		finish(rig.calls[1], ['new']);

		expect(textOfEvents(await second)).toBe('new');
		expect(rig.cache.size()).toBe(2);
	});

	it('given configVersion, namespace, variant and maxQuestionChars, when answers are stored, then each isolates its own key and the key never holds the question text', async () => {
		const stored: string[] = [];
		const cache = {
			get: () => undefined,
			set: (key: string) => {
				stored.push(key);
			}
		};
		for (const options of [
			{},
			{ configVersion: 'c2' },
			{ namespace: 'other' },
			{ variant: () => 'admin' },
			{ maxQuestionChars: 5 }
		]) {
			const rig = cacheRig({ cache, ...options });
			const all = drain(rig.wrapped(request()));
			await rig.started(1);
			finish(rig.calls[0], ['answer']);
			await all;
		}

		expect(new Set(stored).size).toBe(5);
		expect(stored[0]).toBe(await keyOf());
		expect(stored[1]).toBe(await keyOf(QUESTION, 'v1', { configVersion: 'c2' }));
		expect(stored[2]).toBe(await keyOf(QUESTION, 'v1', { namespace: 'other' }));
		expect(stored[3]).toBe(await keyOf(QUESTION, 'v1', { variant: 'admin' }));
		expect(stored[4]).toBe(await keyOf(QUESTION, 'v1', { maxQuestionChars: 5 }));
		for (const key of stored) expect(key.toLowerCase()).not.toContain('cancel');
	});

	it('given a ttl, when it passes on a fake clock, then the entry expires and the question is asked again', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		const rig = cacheRig({ ttlMs: 1_000 });
		const first = drain(rig.wrapped(request()));
		await rig.started(1);
		finish(rig.calls[0], ['answer']);
		await first;
		vi.setSystemTime(Date.now() + 999);
		const warm = await drain(rig.wrapped(request()));
		vi.setSystemTime(Date.now() + 2);

		const cold = drain(rig.wrapped(request()));
		await rig.started(2);
		finish(rig.calls[1], ['again']);

		expect(textOfEvents(warm)).toBe('answer');
		expect(textOfEvents(await cold)).toBe('again');
	});

	it('given a signal that is already aborted, when the stream is read, then it rejects with the reason before any lookup or provider call', async () => {
		const rig = cacheRig();
		const reason = new Error('gone');
		const controller = new AbortController();
		controller.abort(reason);

		const outcome = await settle(drain(rig.wrapped(request({ signal: controller.signal }))));

		expect(outcome).toStrictEqual({ ok: false, error: reason });
		expect(rig.calls).toHaveLength(0);
		expect(rig.events).toHaveLength(0);
	});

	it('given fake timers, when a miss and a hit run, then the wrapper schedules no timer', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'] });
		const rig = cacheRig();
		const first = drain(rig.wrapped(request()));
		await rig.started(1);
		finish(rig.calls[0], ['answer']);
		await first;
		await drain(rig.wrapped(request()));

		expect(vi.getTimerCount()).toBe(0);
	});

	it('given a provider that returns a promise of a stream, when it streams, then the wrapper accepts it', async () => {
		const given = deferred<AsyncIterable<ProviderStreamEvent>>();
		const wrapped = withAnswerCacheStream(() => given.promise, {
			cache: createMemoryAnswerCache(),
			ttlMs: 1_000,
			corpusVersion: 'v1'
		});
		const all = drain(wrapped(request()));
		given.resolve(eventsOf(textDelta('late'), doneEvent()));

		expect(textOfEvents(await all)).toBe('late');
	});

	it('given a provider that returns something that is not iterable, when it streams, then the consumer fails and nothing is stored', async () => {
		const cache = createMemoryAnswerCache();
		const wrapped = withAnswerCacheStream(() => 42 as never, {
			cache,
			ttlMs: 1_000,
			corpusVersion: 'v1'
		});

		const outcome = await settle(drain(wrapped(request())));

		expect(outcome.ok).toBe(false);
		expect(cache.size()).toBe(0);
	});

	it('given a provider function that throws, when it streams, then the consumer gets the error and a later request starts fresh', async () => {
		const cache = createMemoryAnswerCache();
		let calls = 0;
		const wrapped = withAnswerCacheStream(
			() => {
				calls += 1;
				if (calls === 1) throw new Error('sync boom');
				return scripted(['ok']);
			},
			{ cache, ttlMs: 1_000, corpusVersion: 'v1' }
		);

		const first = await settle(drain(wrapped(request())));
		const second = await drain(wrapped(request()));

		expect(first.ok).toBe(false);
		expect(textOfEvents(second)).toBe('ok');
		expect(cache.size()).toBe(1);
	});

	it('given all of the above, when the file ends, then no rejection went unhandled', async () => {
		await until(() => true);
		expect(guard.seen).toStrictEqual([]);
		guard.stop();
	});
});
