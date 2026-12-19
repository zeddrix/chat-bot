import { getEventListeners } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type { ChatContext, GenerateInput, GenerateResult } from '../../../lib/core/types.js';
import {
	buildAnswerCacheKey,
	createMemoryAnswerCache,
	withAnswerCache
} from '../../../lib/retrieval/answer-cache.js';
import { createFaqMatcher, withFaqShortCircuit } from '../../../lib/retrieval/faq.js';
import type {
	AnswerCache,
	AnswerCacheEvent,
	AnswerCacheOptions
} from '../../../lib/retrieval/types.js';

function within<T>(promise: Promise<T>, label: string): Promise<T> {
	let done = false;
	const guard = new Promise<never>((_, reject) => {
		const spin = (turns: number) => {
			if (done) return;
			if (turns === 0) reject(new Error(`${label} never settled`));
			else setImmediate(() => spin(turns - 1));
		};
		spin(2000);
	});
	return Promise.race([promise, guard]).finally(() => {
		done = true;
	});
}

vi.setConfig({ testTimeout: 30_000 });

const CTX: ChatContext = { userId: 'user-1', clientId: '192.0.2.1' };
const WAIT = { timeout: 10_000 };

function input(overrides: Partial<GenerateInput> = {}): GenerateInput {
	return {
		messages: [{ role: 'user', content: 'How do I cancel?' }],
		userMessage: 'How do I cancel?',
		history: [],
		documents: [],
		ctx: CTX,
		...overrides
	};
}

interface Pending {
	input: GenerateInput;
	resolve(result: GenerateResult): void;
	reject(error: unknown): void;
}

function harness(options: Partial<AnswerCacheOptions> = {}) {
	const pending: Pending[] = [];
	const generate = vi.fn(
		(given: GenerateInput) =>
			new Promise<GenerateResult>((resolve, reject) => {
				pending.push({ input: given, resolve, reject });
			})
	);
	const cache = createMemoryAnswerCache();
	const events: AnswerCacheEvent[] = [];
	const wrapped = withAnswerCache(generate, {
		cache,
		ttlMs: 60_000,
		corpusVersion: 'v1',
		onEvent: (event) => {
			events.push(event);
		},
		...options
	});
	const started = (count: number) =>
		vi.waitFor(() => expect(pending.length).toBeGreaterThanOrEqual(count), WAIT);
	return { pending, generate, cache, events, wrapped, started };
}

function joined(events: AnswerCacheEvent[], count: number) {
	return vi.waitFor(
		() => expect(events.filter((event) => event.kind === 'coalesced')).toHaveLength(count),
		WAIT
	);
}

async function storedText(cache: AnswerCache): Promise<string | undefined> {
	return cache.get(
		await buildAnswerCacheKey({ question: 'How do I cancel?', corpusVersion: 'v1' })
	);
}

function listeners(signal: AbortSignal): number {
	return getEventListeners(signal, 'abort').length;
}

function settle<T>(promise: Promise<T>) {
	return promise.then(
		(value) => ({ ok: true as const, value }),
		(error: unknown) => ({ ok: false as const, error })
	);
}

async function flush(): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, 20));
}

describe('withAnswerCache without a signal', () => {
	it('given callers without signals, when three ask the same question, then one flight runs, generate sees no signal key and the answer is stored once', async () => {
		const { wrapped, pending, started, generate, cache, events } = harness();

		const calls = [wrapped(input()), wrapped(input()), wrapped(input())];
		await started(1);
		pending[0].resolve({ text: 'Open billing.' });
		const results = await within(Promise.all(calls), 'calls');

		expect(generate).toHaveBeenCalledTimes(1);
		expect('signal' in pending[0].input).toBe(false);
		expect(results.map((result) => result.text)).toStrictEqual(Array(3).fill('Open billing.'));
		expect(cache.size()).toBe(1);
		expect(events.map((event) => event.kind).sort()).toStrictEqual([
			'coalesced',
			'coalesced',
			'miss',
			'stored'
		]);
	});
});

describe('withAnswerCache single flight with signals', () => {
	it('given a caller with a signal, when it asks, then generate runs once with a flight signal that is neither the caller signal nor aborted, and the answer is stored', async () => {
		const { wrapped, pending, started, cache, events } = harness();
		const controller = new AbortController();

		const call = wrapped(input({ signal: controller.signal }));
		await started(1);
		const flightSignal = pending[0].input.signal;
		pending[0].resolve({ text: 'Open billing.' });

		expect((await within(call, 'call')).text).toBe('Open billing.');
		expect(flightSignal).toBeDefined();
		expect(flightSignal).not.toBe(controller.signal);
		expect(flightSignal?.aborted).toBe(false);
		expect(cache.size()).toBe(1);
		expect(events.map((event) => event.kind)).toStrictEqual(['miss', 'stored']);
		expect(listeners(controller.signal)).toBe(0);
	});

	it('given a sole caller, when it aborts mid flight, then it rejects with the reason, the flight is aborted, a late answer is never stored and a new caller starts a fresh flight', async () => {
		const { wrapped, pending, started, cache, generate } = harness();
		const controller = new AbortController();
		const reason = new Error('left');

		const first = settle(wrapped(input({ signal: controller.signal })));
		await started(1);
		controller.abort(reason);
		const outcome = await within(first, 'first');
		const doomed = pending[0];
		const second = wrapped(input());
		await started(2);
		doomed.resolve({ text: 'stale answer' });
		pending[1].resolve({ text: 'fresh answer' });

		expect(outcome).toStrictEqual({ ok: false, error: reason });
		expect(doomed.input.signal?.aborted).toBe(true);
		expect(doomed.input.signal?.reason).toBe(reason);
		expect(generate).toHaveBeenCalledTimes(2);
		expect((await within(second, 'second')).text).toBe('fresh answer');
		await flush();
		expect(cache.size()).toBe(1);
		expect(listeners(controller.signal)).toBe(0);
	});

	it('given two callers on one flight, when one aborts, then it rejects alone, the flight keeps running and the other gets the answer which is stored', async () => {
		const { wrapped, pending, started, cache, generate, events } = harness();
		const quitter = new AbortController();
		const stayer = new AbortController();
		const reason = new Error('quitter left');

		const left = settle(wrapped(input({ signal: quitter.signal })));
		const stayed = wrapped(input({ signal: stayer.signal }));
		await started(1);
		await joined(events, 1);
		quitter.abort(reason);
		const gone = await within(left, 'left');
		pending[0].resolve({ text: 'Open billing.' });

		expect(gone).toStrictEqual({ ok: false, error: reason });
		expect(pending[0].input.signal?.aborted).toBe(false);
		expect((await within(stayed, 'stayed')).text).toBe('Open billing.');
		expect(generate).toHaveBeenCalledTimes(1);
		expect(cache.size()).toBe(1);
		expect(listeners(quitter.signal) + listeners(stayer.signal)).toBe(0);
	});

	it('given two callers, when the first aborts then the second aborts, then only the last abort cancels the flight and neither answer is stored', async () => {
		const { wrapped, pending, started, cache, events } = harness();
		const one = new AbortController();
		const two = new AbortController();
		const reasonOne = new Error('one left');
		const reasonTwo = new Error('two left');

		const first = settle(wrapped(input({ signal: one.signal })));
		const second = settle(wrapped(input({ signal: two.signal })));
		await started(1);
		await joined(events, 1);
		one.abort(reasonOne);
		const firstOutcome = await within(first, 'first');
		expect(pending[0].input.signal?.aborted).toBe(false);
		two.abort(reasonTwo);
		const secondOutcome = await within(second, 'second');
		pending[0].resolve({ text: 'late' });
		await flush();

		expect(firstOutcome).toStrictEqual({ ok: false, error: reasonOne });
		expect(secondOutcome).toStrictEqual({ ok: false, error: reasonTwo });
		expect(pending[0].input.signal?.aborted).toBe(true);
		expect(pending[0].input.signal?.reason).toBe(reasonTwo);
		expect(cache.size()).toBe(0);
	});

	it('given a caller without a signal and another with one, when the signalled caller aborts, then the flight is never cancelled and the unsignalled caller is answered', async () => {
		const { wrapped, pending, started, cache, events } = harness();
		const controller = new AbortController();
		const reason = new Error('signalled left');

		const plain = wrapped(input());
		const signalled = settle(wrapped(input({ signal: controller.signal })));
		await started(1);
		await joined(events, 1);
		controller.abort(reason);
		const outcome = await within(signalled, 'signalled');
		pending[0].resolve({ text: 'Open billing.' });

		expect(outcome).toStrictEqual({ ok: false, error: reason });
		expect((await within(plain, 'plain')).text).toBe('Open billing.');
		expect(cache.size()).toBe(1);
	});

	it('given a flight created by a caller with a signal and joined by one without, when the creator aborts, then the flight is not cancelled, the plain caller gets the answer and it is stored', async () => {
		const { wrapped, pending, started, cache, events } = harness();
		const controller = new AbortController();
		const reason = new Error('creator left');

		const creator = settle(wrapped(input({ signal: controller.signal })));
		await started(1);
		const plain = wrapped(input());
		await joined(events, 1);
		controller.abort(reason);
		const outcome = await within(creator, 'creator');
		pending[0].resolve({ text: 'Open billing.' });

		expect(outcome).toStrictEqual({ ok: false, error: reason });
		expect(pending[0].input.signal?.aborted).toBe(false);
		expect((await within(plain, 'plain')).text).toBe('Open billing.');
		expect(await storedText(cache)).toBe('Open billing.');
		expect(listeners(controller.signal)).toBe(0);
	});

	it('given a flight started by a caller without a signal, when a signalled joiner aborts, then it rejects and the flight and its answer are untouched', async () => {
		const { wrapped, pending, started, cache, events } = harness();
		const controller = new AbortController();
		const reason = new Error('joiner left');

		const plain = wrapped(input());
		await started(1);
		const joiner = settle(wrapped(input({ signal: controller.signal })));
		await joined(events, 1);
		controller.abort(reason);
		const outcome = await within(joiner, 'joiner');
		pending[0].resolve({ text: 'Open billing.' });

		expect(outcome).toStrictEqual({ ok: false, error: reason });
		expect('signal' in pending[0].input).toBe(false);
		expect((await within(plain, 'plain')).text).toBe('Open billing.');
		expect(cache.size()).toBe(1);
	});

	it('given 25 callers with a seeded mix of aborts, when some abort, then each aborted caller rejects, the rest share one answer from one generate and the flight is not cancelled', async () => {
		const { wrapped, pending, started, generate, cache, events } = harness();
		let seed = 20261219;
		const random = () => {
			seed = (seed * 1664525 + 1013904223) >>> 0;
			return seed / 2 ** 32;
		};
		const controllers = Array.from({ length: 25 }, () => new AbortController());
		const calls = controllers.map((controller, index) =>
			settle(wrapped(input({ signal: index % 5 === 0 ? undefined : controller.signal })))
		);
		await started(1);
		await joined(events, 24);
		const quitting = controllers.map((_, index) => index % 5 !== 0 && random() < 0.5);
		const reasons = controllers.map((_, index) => new Error(`caller ${index} left`));
		quitting.forEach((quit, index) => {
			if (quit) controllers[index].abort(reasons[index]);
		});
		pending[0].resolve({ text: 'shared' });
		const outcomes = await within(Promise.all(calls), 'calls');

		expect(generate).toHaveBeenCalledTimes(1);
		outcomes.forEach((outcome, index) => {
			expect(outcome.ok, `caller ${index}`).toBe(!quitting[index]);
			if (outcome.ok) expect(outcome.value.text).toBe('shared');
			else expect(outcome.error).toBe(reasons[index]);
		});
		expect(quitting.some(Boolean) && quitting.some((quit) => !quit)).toBe(true);
		expect(cache.size()).toBe(1);
		controllers.forEach((controller) => expect(listeners(controller.signal)).toBe(0));
	});

	it('given every one of many callers aborts, when the last one aborts, then the flight is cancelled and every caller rejects', async () => {
		const { wrapped, pending, started, cache, events } = harness();
		const controllers = Array.from({ length: 10 }, () => new AbortController());
		const calls = controllers.map((controller) =>
			settle(wrapped(input({ signal: controller.signal })))
		);
		await started(1);
		await joined(events, 9);

		controllers.slice(0, 9).forEach((controller) => controller.abort());
		expect(pending[0].input.signal?.aborted).toBe(false);
		controllers[9].abort();
		const outcomes = await within(Promise.all(calls), 'calls');

		expect(outcomes.every((outcome) => !outcome.ok)).toBe(true);
		expect(pending[0].input.signal?.aborted).toBe(true);
		pending[0].resolve({ text: 'late' });
		await flush();
		expect(cache.size()).toBe(0);
	});

	it.each(['resolve', 'reject'] as const)(
		'given a doomed flight, when a fresh flight starts and finishes first and the doomed one then %ss late, then the stored answer is the fresh one and a caller who joins in between shares the fresh flight',
		async (lateKind) => {
			const unhandled = vi.fn();
			process.on('unhandledRejection', unhandled);
			try {
				const { wrapped, pending, started, cache, generate, events } = harness();
				const controller = new AbortController();

				const doomedCall = settle(wrapped(input({ signal: controller.signal })));
				await started(1);
				controller.abort();
				await within(doomedCall, 'doomed');
				const fresh = wrapped(input());
				await started(2);
				if (lateKind === 'resolve') pending[0].resolve({ text: 'doomed answer' });
				else pending[0].reject(new Error('doomed failure'));
				await flush();
				const joiner = wrapped(input());
				await joined(events, 1);
				pending[1].resolve({ text: 'fresh answer' });

				expect((await within(fresh, 'fresh')).text).toBe('fresh answer');
				expect((await within(joiner, 'joiner')).text).toBe('fresh answer');
				expect(generate).toHaveBeenCalledTimes(2);
				expect(await storedText(cache)).toBe('fresh answer');
				await flush();
				expect(await storedText(cache)).toBe('fresh answer');
				expect(unhandled).not.toHaveBeenCalled();
			} finally {
				process.off('unhandledRejection', unhandled);
			}
		}
	);

	it('given a doomed flight that settles late after its replacement finished, when a new caller asks, then the replacement answer is served from the cache without a third generate', async () => {
		const { wrapped, pending, started, generate } = harness();
		const controller = new AbortController();

		const doomedCall = settle(wrapped(input({ signal: controller.signal })));
		await started(1);
		controller.abort();
		await within(doomedCall, 'doomed');
		const fresh = wrapped(input());
		await started(2);
		pending[1].resolve({ text: 'fresh answer' });
		await within(fresh, 'fresh');
		pending[0].resolve({ text: 'doomed answer' });
		await flush();
		const again = await within(wrapped(input()), 'again');

		expect(again.text).toBe('fresh answer');
		expect(generate).toHaveBeenCalledTimes(2);
	});

	it('given two signalled callers where one has left, when generate rejects later, then the remaining caller gets that error, the leaver keeps its abort reason and nothing is unhandled', async () => {
		const unhandled = vi.fn();
		process.on('unhandledRejection', unhandled);
		try {
			const { wrapped, pending, started, events } = harness();
			const leaver = new AbortController();
			const stayer = new AbortController();
			const reason = new Error('leaver left');
			const failure = new Error('model failed');

			const left = settle(wrapped(input({ signal: leaver.signal })));
			const stayed = settle(wrapped(input({ signal: stayer.signal })));
			await started(1);
			await joined(events, 1);
			leaver.abort(reason);
			await within(left, 'left');
			pending[0].reject(failure);

			expect(await within(left, 'left')).toStrictEqual({ ok: false, error: reason });
			expect(await within(stayed, 'stayed')).toStrictEqual({ ok: false, error: failure });
			await flush();
			expect(unhandled).not.toHaveBeenCalled();
			expect(listeners(leaver.signal) + listeners(stayer.signal)).toBe(0);
		} finally {
			process.off('unhandledRejection', unhandled);
		}
	});

	it('given a flight whose callers all aborted, when generate rejects later, then no unhandled rejection is raised', async () => {
		const unhandled = vi.fn();
		process.on('unhandledRejection', unhandled);
		try {
			const { wrapped, pending, started } = harness();
			const controller = new AbortController();

			const call = settle(wrapped(input({ signal: controller.signal })));
			await started(1);
			controller.abort();
			await within(call, 'call');
			pending[0].reject(new Error('aborted upstream'));
			await flush();

			expect(unhandled).not.toHaveBeenCalled();
		} finally {
			process.off('unhandledRejection', unhandled);
		}
	});

	it('given a flight that finishes in the same tick the only caller aborts, when generate resolves, then the answer is not stored and the caller rejects', async () => {
		const { wrapped, pending, started, cache } = harness();
		const controller = new AbortController();

		const call = settle(wrapped(input({ signal: controller.signal })));
		await started(1);
		pending[0].resolve({ text: 'raced' });
		controller.abort();
		const outcome = await within(call, 'call');
		await flush();

		expect(outcome.ok).toBe(false);
		expect(cache.size()).toBe(0);
	});

	it('given a flight that already stored its answer, when a caller aborts afterwards, then the stored answer stays and the caller gets what it was given', async () => {
		const { wrapped, pending, started, cache } = harness();
		const controller = new AbortController();

		const call = wrapped(input({ signal: controller.signal }));
		await started(1);
		pending[0].resolve({ text: 'kept' });
		const result = await within(call, 'call');
		controller.abort();

		expect(result.text).toBe('kept');
		expect(cache.size()).toBe(1);
		expect(listeners(controller.signal)).toBe(0);
	});
});

describe('withAnswerCache abort before and around the flight', () => {
	it('given an already aborted signal, when called, then it rejects with the reason and touches neither the version source, the cache nor generate', async () => {
		const get = vi.fn(() => undefined);
		const cache: AnswerCache = { get, set: vi.fn() };
		const corpusVersion = vi.fn(() => 'v1');
		const { wrapped, generate } = harness({ cache, corpusVersion });
		const reason = new Error('before');
		const controller = new AbortController();
		controller.abort(reason);

		await expect(within(wrapped(input({ signal: controller.signal })), 'cold')).rejects.toBe(
			reason
		);
		await expect(
			within(
				wrapped(input({ signal: controller.signal, history: [{ role: 'user', content: 'x' }] })),
				'follow-up'
			)
		).rejects.toBe(reason);

		expect(corpusVersion).not.toHaveBeenCalled();
		expect(get).not.toHaveBeenCalled();
		expect(generate).not.toHaveBeenCalled();
	});

	it('given an aborted signal with the default reason, when called, then it rejects with an AbortError', async () => {
		const { wrapped } = harness();
		const controller = new AbortController();
		controller.abort();

		await expect(
			within(wrapped(input({ signal: controller.signal })), 'cold')
		).rejects.toMatchObject({
			name: 'AbortError'
		});
	});

	it('given the signal aborts while the corpus version is still resolving, when it resolves, then the call rejects and no flight or generate starts', async () => {
		let release: (version: string) => void = () => undefined;
		const corpusVersion = () =>
			new Promise<string>((resolve) => {
				release = resolve;
			});
		const { wrapped, generate, cache } = harness({ corpusVersion });
		const controller = new AbortController();

		const call = settle(wrapped(input({ signal: controller.signal })));
		await flush();
		controller.abort();
		release('v1');
		const outcome = await within(call, 'call');

		expect(outcome.ok).toBe(false);
		expect(generate).not.toHaveBeenCalled();
		expect(cache.size()).toBe(0);
	});

	it('given the signal aborts during a slow cache read that ends in a miss, when the read finishes, then generate is never called', async () => {
		let finishRead: (value: string | undefined) => void = () => undefined;
		let reading = false;
		const cache: AnswerCache = {
			get: () =>
				new Promise<string | undefined>((resolve) => {
					reading = true;
					finishRead = resolve;
				}),
			set: vi.fn()
		};
		const { wrapped, generate } = harness({ cache });
		const controller = new AbortController();

		const call = settle(wrapped(input({ signal: controller.signal })));
		await vi.waitFor(() => expect(reading).toBe(true), WAIT);
		await flush();
		controller.abort();
		const outcome = await within(call, 'call');
		finishRead(undefined);
		await flush();

		expect(outcome.ok).toBe(false);
		expect(generate).not.toHaveBeenCalled();
		expect(cache.set).not.toHaveBeenCalled();
	});

	it('given an event sink that aborts the only caller on the miss event, when the flight reaches generate, then generate is not called', async () => {
		const controller = new AbortController();
		const { wrapped, generate, cache } = harness({
			onEvent: (event) => {
				if (event.kind === 'miss') controller.abort();
			}
		});

		const outcome = await within(settle(wrapped(input({ signal: controller.signal }))), 'call');

		expect(outcome.ok).toBe(false);
		expect(generate).not.toHaveBeenCalled();
		expect(cache.size()).toBe(0);
	});

	it('given a cache hit and a signal, when called, then the cached text comes back without generate and without listeners left', async () => {
		const { wrapped, pending, started, generate } = harness();
		const warm = wrapped(input());
		await started(1);
		pending[0].resolve({ text: 'cached text' });
		await within(warm, 'warm');
		const controller = new AbortController();

		const hit = await wrapped(input({ signal: controller.signal }));

		expect(hit).toStrictEqual({ text: 'cached text' });
		expect(generate).toHaveBeenCalledTimes(1);
		expect(listeners(controller.signal)).toBe(0);
	});

	it('given a follow-up turn that bypasses the cache, when called with a signal, then generate gets that very signal and an abort rejection passes through', async () => {
		const { wrapped, pending, started, events } = harness();
		const controller = new AbortController();
		const reason = new Error('stop');

		const call = settle(
			wrapped(input({ signal: controller.signal, history: [{ role: 'user', content: 'earlier' }] }))
		);
		await started(1);
		expect(pending[0].input.signal).toBe(controller.signal);
		pending[0].reject(reason);

		expect(await within(call, 'call')).toStrictEqual({ ok: false, error: reason });
		expect(events.map((event) => event.kind)).toStrictEqual(['bypass']);
	});

	it('given a generate that fails for another reason, when two signalled callers wait, then both reject with that error and the key can be asked again', async () => {
		const { wrapped, pending, started, generate } = harness();
		const one = new AbortController();
		const two = new AbortController();

		const first = settle(wrapped(input({ signal: one.signal })));
		const second = settle(wrapped(input({ signal: two.signal })));
		await started(1);
		await flush();
		const failure = new Error('boom');
		pending[0].reject(failure);
		const failures = [await within(first, 'first'), await within(second, 'second')];
		await flush();
		const retry = wrapped(input());
		await started(2);
		pending[1].resolve({ text: 'second try' });

		expect(failures).toStrictEqual([
			{ ok: false, error: failure },
			{ ok: false, error: failure }
		]);
		expect((await within(retry, 'retry')).text).toBe('second try');
		expect(generate).toHaveBeenCalledTimes(2);
		expect(listeners(one.signal) + listeners(two.signal)).toBe(0);
	});
});

describe('withFaqShortCircuit with a signal', () => {
	it('given a signal, when the FAQ matches, then it answers without generate, and on a miss generate gets the input with the same signal', async () => {
		const matcher = createFaqMatcher([{ question: 'How do I cancel?', answer: 'Open billing.' }]);
		const generate = vi.fn(async (given: GenerateInput) => ({ text: given.userMessage }));
		const wrapped = withFaqShortCircuit(generate, matcher);
		const controller = new AbortController();

		const matched = await wrapped(input({ signal: controller.signal }));
		const missed = await wrapped(
			input({ userMessage: 'something else entirely', signal: controller.signal })
		);

		expect(matched).toStrictEqual({ text: 'Open billing.' });
		expect(missed.text).toBe('something else entirely');
		expect(generate).toHaveBeenCalledTimes(1);
		expect(generate.mock.calls[0][0].signal).toBe(controller.signal);
	});
});
