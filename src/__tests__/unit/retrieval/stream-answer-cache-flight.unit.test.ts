import { afterAll, describe, expect, it, vi } from 'vitest';
import type { GenerateToolEvent } from '../../../lib/core/types.js';
import type { ProviderStreamEvent } from '../../../lib/providers/types.js';
import {
	controlledStream,
	deferred,
	doneEvent,
	textDelta,
	until,
	type ControlledStream
} from '../core/stream-harness.js';
import { createMemoryAnswerCache } from '../../../lib/retrieval/answer-cache.js';
import { withAnswerCacheStream } from '../../../lib/retrieval/stream-cache.js';
import {
	QUESTION,
	cacheRig,
	drain,
	finish,
	kinds,
	listeners,
	request,
	settle,
	settleAll,
	textOfEvents,
	typesOfEvents,
	unhandled,
	type CacheRig
} from './stream-cache-harness.js';

const guard = unhandled();
afterAll(() => {
	guard.stop();
});

interface Consumer {
	iterator: AsyncIterableIterator<ProviderStreamEvent>;
	events: ProviderStreamEvent[];
	finished: Promise<{ ok: true } | { ok: false; error: unknown }>;
	controller: AbortController | undefined;
}

function consumer(rig: CacheRig, withSignal = false, question = QUESTION): Consumer {
	const controller = withSignal ? new AbortController() : undefined;
	const iterator = rig.wrapped(request(controller ? { signal: controller.signal } : {}, question));
	const events: ProviderStreamEvent[] = [];
	const finished = (async () => {
		try {
			for (;;) {
				const step = await iterator.next();
				if (step.done) return { ok: true as const };
				events.push(step.value);
			}
		} catch (error) {
			return { ok: false as const, error };
		}
	})();
	return { iterator, events, finished, controller };
}

function coalesced(rig: CacheRig): number {
	return rig.events.filter((event) => event.kind === 'coalesced').length;
}

function members(rig: CacheRig, count: number, withSignal = false): Promise<Consumer[]> {
	const list: Consumer[] = [];
	return (async () => {
		for (let index = 0; index < count; index += 1) {
			list.push(consumer(rig, withSignal));
			if (index === 0) await rig.started(1);
			else await until(() => coalesced(rig) >= index);
		}
		return list;
	})();
}

describe('withAnswerCacheStream single flight', () => {
	it('given two concurrent identical streams, when the provider streams, then one provider call answers both with the same events and one store', async () => {
		const rig = cacheRig();
		const [leader, follower] = await members(rig, 2);

		rig.calls[0].stream.push(textDelta('Open '));
		await until(() => leader.events.length === 1 && follower.events.length === 1);
		finish(rig.calls[0], ['billing.']);
		rig.calls[0].stream.end();
		await Promise.all([leader.finished, follower.finished]);

		expect(rig.calls).toHaveLength(1);
		expect(typesOfEvents(leader.events)).toStrictEqual(['delta', 'delta', 'done']);
		expect(follower.events).toStrictEqual(leader.events);
		expect(textOfEvents(follower.events)).toBe('Open billing.');
		expect(rig.cache.size()).toBe(1);
		expect(kinds(rig.events).sort()).toStrictEqual(['coalesced', 'miss', 'stored']);
	});

	it('given two streams on one flight, when one consumer changes the events it received, then the other consumer and a later hit are unaffected', async () => {
		const rig = cacheRig();
		const [leader, follower] = await members(rig, 2);

		finish(rig.calls[0], ['clean']);
		await Promise.all([leader.finished, follower.finished]);
		const first = leader.events[0];
		if (first?.type === 'delta') first.text = 'tampered';
		const hit = await drain(rig.wrapped(request()));

		expect(follower.events[0]).toStrictEqual({ type: 'delta', text: 'clean' });
		expect(follower.events[0]).not.toBe(leader.events[0]);
		expect(textOfEvents(hit)).toBe('clean');
	});

	it('given a follower that joins after two deltas, when it reads, then it first receives the buffered deltas and then the live ones', async () => {
		const rig = cacheRig();
		const leader = consumer(rig);
		await rig.started(1);
		rig.calls[0].stream.push(textDelta('a'));
		rig.calls[0].stream.push(textDelta('b'));
		await until(() => leader.events.length === 2);

		const follower = consumer(rig);
		await until(() => coalesced(rig) === 1);
		rig.calls[0].stream.push(textDelta('c'));
		rig.calls[0].stream.push(doneEvent());
		await Promise.all([leader.finished, follower.finished]);

		expect(textOfEvents(follower.events)).toBe('abc');
		expect(follower.events).toStrictEqual(leader.events);
		expect(rig.calls).toHaveLength(1);
	});

	it('given a cache read in flight, when a second stream joins, then one read answers both as a hit and the provider is never called', async () => {
		const gate = deferred<string>();
		const get = vi.fn(() => gate.promise);
		const rig = cacheRig({ cache: { get, set: () => undefined } });
		const first = consumer(rig);
		await until(() => get.mock.calls.length === 1);
		const second = consumer(rig);
		await until(() => coalesced(rig) === 1);

		gate.resolve('stored answer');
		await Promise.all([first.finished, second.finished]);

		expect(get).toHaveBeenCalledTimes(1);
		expect(first.events).toStrictEqual(second.events);
		expect(textOfEvents(first.events)).toBe('stored answer');
		expect(typesOfEvents(first.events)).toStrictEqual(['delta', 'done']);
		expect(rig.calls).toHaveLength(0);
		expect(kinds(rig.events).sort()).toStrictEqual(['coalesced', 'hit']);
	});

	it('given different questions, when they stream at once, then each has its own flight and provider call', async () => {
		const rig = cacheRig();
		const one = consumer(rig, false, 'How do I cancel?');
		const two = consumer(rig, false, 'Where is my invoice?');
		await rig.started(2);

		finish(rig.calls[0], ['one']);
		finish(rig.calls[1], ['two']);
		await Promise.all([one.finished, two.finished]);

		expect(rig.calls).toHaveLength(2);
		expect(coalesced(rig)).toBe(0);
		expect(rig.cache.size()).toBe(2);
	});

	it('given a flight, when a provider call is made, then it gets the flight signal, never a caller signal, and no caller listener remains after completion', async () => {
		const rig = cacheRig();
		const [leader, follower] = await members(rig, 2, true);
		const flightSignal = rig.calls[0].input.signal;

		finish(rig.calls[0], ['answer']);
		await Promise.all([leader.finished, follower.finished]);

		expect(flightSignal).toBeDefined();
		expect(flightSignal).not.toBe(leader.controller?.signal);
		expect(flightSignal).not.toBe(follower.controller?.signal);
		expect(flightSignal?.aborted).toBe(false);
		expect(rig.calls[0].input.userMessage).toBe(QUESTION);
		expect(listeners(leader.controller?.signal as AbortSignal)).toBe(0);
		expect(listeners(follower.controller?.signal as AbortSignal)).toBe(0);
	});

	it('given six streams on one flight and a slow cache write, when the provider finishes, then the answer is written once and done is delivered only after the write', async () => {
		const gate = deferred<void>();
		const set = vi.fn(() => gate.promise);
		const rig = cacheRig({ cache: { get: () => undefined, set } });
		const all = await members(rig, 6);
		rig.calls[0].stream.push(textDelta('answer'));
		await until(() => all.every((one) => one.events.length === 1));

		rig.calls[0].stream.push(doneEvent());
		await until(() => set.mock.calls.length === 1);
		await settleAll();
		const before = all.map((one) => typesOfEvents(one.events));
		gate.resolve();
		await Promise.all(all.map((one) => one.finished));

		expect(before).toStrictEqual(Array(6).fill(['delta']));
		expect(set).toHaveBeenCalledTimes(1);
		for (const one of all) expect(typesOfEvents(one.events)).toStrictEqual(['delta', 'done']);
		expect(kinds(rig.events).filter((kind) => kind === 'stored')).toHaveLength(1);
	});

	it('given every stream leaving while the cache write is pending, when the write finishes, then done is never delivered, the provider was returned once and the flight is gone', async () => {
		const gate = deferred<void>();
		const set = vi.fn(() => gate.promise);
		const rig = cacheRig({ cache: { get: () => undefined, set } });
		const all = await members(rig, 2, true);
		rig.calls[0].stream.push(textDelta('answer'));
		await until(() => all.every((one) => one.events.length === 1));
		rig.calls[0].stream.push(doneEvent());
		await until(() => set.mock.calls.length === 1);

		for (const one of all) await one.iterator.return?.();
		gate.resolve();
		await settleAll();
		const fresh = consumer(rig);
		await rig.started(2);
		finish(rig.calls[1], ['again']);
		await fresh.finished;

		expect(all.map((one) => typesOfEvents(one.events))).toStrictEqual([['delta'], ['delta']]);
		expect(rig.calls[0].stream.returned).toBe(1);
		expect(rig.calls).toHaveLength(2);
		expect(textOfEvents(fresh.events)).toBe('again');
	});

	it('given consumers that read at different speeds, when events arrive, then every consumer sees the same order', async () => {
		const rig = cacheRig();
		const fast = consumer(rig);
		await rig.started(1);
		const slowIterator = rig.wrapped(request());
		const slow: ProviderStreamEvent[] = [];
		const slowFirst = slowIterator.next();
		await until(() => coalesced(rig) === 1);
		for (const piece of ['1', '2', '3', '4']) rig.calls[0].stream.push(textDelta(piece));
		rig.calls[0].stream.push(doneEvent());
		await fast.finished;
		const first = await slowFirst;
		if (!first.done) slow.push(first.value);
		for (;;) {
			const step = await slowIterator.next();
			if (step.done) break;
			slow.push(step.value);
		}

		expect(slow).toStrictEqual(fast.events);
		expect(textOfEvents(slow)).toBe('1234');
	});
});

describe('withAnswerCacheStream leaving a flight', () => {
	const orders = [
		[0, 1, 2],
		[0, 2, 1],
		[1, 0, 2],
		[1, 2, 0],
		[2, 0, 1],
		[2, 1, 0]
	];
	const cases = orders.flatMap((order) =>
		(['return', 'signal', 'mixed'] as const).map((how) => [order.join(''), how, order] as const)
	);

	it.each(cases)(
		'given three streams on one flight leaving in order %s by %s, when the first two leave, then the flight lives and when the last leaves it is aborted, its provider returned once and a late answer is never stored',
		async (_label, how, order) => {
			const rig = cacheRig();
			const all = await members(rig, 3, true);
			const flightSignal = rig.calls[0].input.signal as AbortSignal;
			const reason = new Error('left');
			const leave = async (index: number) => {
				const target = all[index];
				if (how === 'return' || (how === 'mixed' && index % 2 === 1)) {
					await target.iterator.return?.();
				} else {
					target.controller?.abort(reason);
				}
			};

			await leave(order[0]);
			await settleAll();
			expect(flightSignal.aborted).toBe(false);
			await leave(order[1]);
			await settleAll();
			expect(flightSignal.aborted).toBe(false);
			expect(rig.calls[0].stream.returned).toBe(0);
			await leave(order[2]);
			await until(() => rig.calls[0].stream.returned === 1);

			expect(flightSignal.aborted).toBe(true);
			rig.calls[0].stream.push(textDelta('late'));
			rig.calls[0].stream.push(doneEvent());
			const fresh = consumer(rig);
			await rig.started(2);
			finish(rig.calls[1], ['fresh']);
			await fresh.finished;
			await settleAll();

			expect(rig.calls[0].stream.returned).toBe(1);
			expect(rig.calls).toHaveLength(2);
			expect(rig.calls[1].input.signal?.aborted).toBe(false);
			expect(textOfEvents(fresh.events)).toBe('fresh');
			expect(rig.cache.size()).toBe(1);
			for (const one of all) {
				const outcome = await one.finished;
				if (!outcome.ok) expect(outcome.error).toBe(reason);
				if (one.controller) expect(listeners(one.controller.signal)).toBe(0);
			}
			expect(guard.seen).toStrictEqual([]);
		}
	);

	it('given a leader that leaves and a follower that stays, when the provider finishes, then the follower gets the full text, the flight was never aborted and the answer is stored', async () => {
		const rig = cacheRig();
		const [leader, follower] = await members(rig, 2, true);
		rig.calls[0].stream.push(textDelta('a'));
		await until(() => follower.events.length === 1);

		await leader.iterator.return?.();
		rig.calls[0].stream.push(textDelta('b'));
		rig.calls[0].stream.push(doneEvent());
		await follower.finished;

		expect(textOfEvents(follower.events)).toBe('ab');
		expect(rig.calls[0].input.signal?.aborted).toBe(false);
		expect(rig.calls[0].stream.returned).toBeLessThanOrEqual(1);
		expect(rig.cache.size()).toBe(1);
		expect(leader.events).toHaveLength(1);
	});

	it('given a follower that leaves and a leader that stays, when the provider finishes, then the leader gets the full text and the answer is stored', async () => {
		const rig = cacheRig();
		const [leader, follower] = await members(rig, 2, true);

		follower.controller?.abort(new Error('gone'));
		finish(rig.calls[0], ['x', 'y']);
		await leader.finished;

		expect(textOfEvents(leader.events)).toBe('xy');
		expect(rig.cache.size()).toBe(1);
		expect((await follower.finished).ok).toBe(false);
	});

	it('given a stream waiting for the next event, when its signal aborts, then the pending read rejects with the reason, its listener is removed and a remaining stream keeps the flight', async () => {
		const rig = cacheRig();
		const [leaver, stayer] = await members(rig, 2, true);
		const reason = new Error('bye');

		leaver.controller?.abort(reason);
		const outcome = await leaver.finished;
		finish(rig.calls[0], ['ok']);
		await stayer.finished;

		expect(outcome).toStrictEqual({ ok: false, error: reason });
		expect(listeners(leaver.controller?.signal as AbortSignal)).toBe(0);
		expect(textOfEvents(stayer.events)).toBe('ok');
		expect(rig.calls[0].input.signal?.aborted).toBe(false);
	});

	it('given a sole stream waiting for the first event, when its signal aborts, then the read rejects with the reason and the flight signal carries the same reason', async () => {
		const rig = cacheRig();
		const [only] = await members(rig, 1, true);
		const reason = new Error('sole');

		only.controller?.abort(reason);

		expect(await only.finished).toStrictEqual({ ok: false, error: reason });
		expect(rig.calls[0].input.signal?.aborted).toBe(true);
		expect(rig.calls[0].input.signal?.reason).toBe(reason);
	});

	it('given a stream waiting on a provider that never speaks, when return is called, then it resolves done at once and the pending read ends done', async () => {
		const rig = cacheRig();
		const [only] = await members(rig, 1);

		const closed = await only.iterator.return?.();

		expect(closed?.done).toBe(true);
		expect(await only.finished).toStrictEqual({ ok: true });
		await until(() => rig.calls[0].stream.returned === 1);
		expect(rig.calls[0].input.signal?.aborted).toBe(true);
	});

	it('given repeated and late closes, when return is called three times and the signal then aborts, then the leaving is counted once and a second stream keeps the flight', async () => {
		const rig = cacheRig();
		const [leader, follower] = await members(rig, 2, true);

		await leader.iterator.return?.();
		await leader.iterator.return?.();
		await leader.iterator.return?.();
		leader.controller?.abort(new Error('after close'));
		await settleAll();

		expect(rig.calls[0].input.signal?.aborted).toBe(false);
		await follower.iterator.return?.();
		await until(() => rig.calls[0].stream.returned === 1);
		expect(rig.calls[0].input.signal?.aborted).toBe(true);
		expect(rig.calls[0].stream.returned).toBe(1);
	});

	it('given a signal that is already aborted, when a stream joins a running flight, then it rejects with the reason, is not counted and the others keep the flight', async () => {
		const rig = cacheRig();
		const [leader] = await members(rig, 1);
		const late = new AbortController();
		const reason = new Error('born aborted');
		late.abort(reason);

		const outcome = await settle(rig.wrapped(request({ signal: late.signal })).next());
		finish(rig.calls[0], ['ok']);
		await leader.finished;

		expect(outcome).toStrictEqual({ ok: false, error: reason });
		expect(coalesced(rig)).toBe(0);
		expect(textOfEvents(leader.events)).toBe('ok');
	});

	it('given a stream that is closed while its key is being computed, when the key arrives, then it never joins and the provider is not called', async () => {
		const gate = deferred<string>();
		const rig = cacheRig({ corpusVersion: () => gate.promise });
		const only = consumer(rig);
		await settleAll();

		await only.iterator.return?.();
		gate.resolve('v1');
		await settleAll();

		expect(rig.calls).toHaveLength(0);
		expect(await only.finished).toStrictEqual({ ok: true });
		expect(kinds(rig.events)).toStrictEqual([]);
	});

	it('given the only stream leaving while the cache read is pending, when the read comes back as a miss, then the provider is never called', async () => {
		const gate = deferred<string | undefined>();
		const rig = cacheRig({ cache: { get: () => gate.promise, set: () => undefined } });
		const only = consumer(rig);
		await settleAll();

		await only.iterator.return?.();
		gate.resolve(undefined);
		await settleAll();

		expect(rig.calls).toHaveLength(0);
		expect(kinds(rig.events)).toStrictEqual(['miss']);
		expect(await only.finished).toStrictEqual({ ok: true });
	});

	it('given a signal that aborts while the corpus version is pending, when the version arrives, then the read rejects with the reason, the provider is never called and a new stream starts a fresh flight', async () => {
		const gate = deferred<string>();
		const rig = cacheRig({ corpusVersion: () => gate.promise });
		const controller = new AbortController();
		const reason = new Error('left during key');
		const first = settle(rig.wrapped(request({ signal: controller.signal })).next());
		await settleAll();

		controller.abort(reason);
		gate.resolve('v1');
		const outcome = await first;
		const fresh = consumer(rig);
		await rig.started(1);
		finish(rig.calls[0], ['fresh']);
		await fresh.finished;

		expect(outcome).toStrictEqual({ ok: false, error: reason });
		expect(rig.calls).toHaveLength(1);
		expect(coalesced(rig)).toBe(0);
		expect(textOfEvents(fresh.events)).toBe('fresh');
		expect(listeners(controller.signal)).toBe(0);
	});

	it.each([
		['return', 'return'],
		['signal', 'signal']
	] as const)(
		'given the only stream leaving by %s while generateStream is still pending, when the provider stream arrives, then it is returned once, nothing is forwarded or stored',
		async (_label, how) => {
			const gate = deferred<ControlledStream>();
			let asked = 0;
			const cache = createMemoryAnswerCache();
			const wrapped = withAnswerCacheStream(
				() => {
					asked += 1;
					return gate.promise;
				},
				{ cache, ttlMs: 60_000, corpusVersion: 'v1' }
			);
			const controller = new AbortController();
			const iterator = wrapped(request({ signal: controller.signal }));
			const events: ProviderStreamEvent[] = [];
			const read = settle(
				(async () => {
					for (;;) {
						const step = await iterator.next();
						if (step.done) return;
						events.push(step.value);
					}
				})()
			);
			await until(() => asked === 1);

			if (how === 'return') await iterator.return?.();
			else controller.abort(new Error('left'));
			const live = controlledStream();
			live.push(textDelta('ghost'));
			live.push(doneEvent());
			gate.resolve(live);
			await until(() => live.returned === 1);
			await settleAll();
			await read;

			expect(live.returned).toBe(1);
			expect(events).toStrictEqual([]);
			expect(cache.size()).toBe(0);
		}
	);

	it('given overlapping next calls, when events arrive one at a time, then the results come in order and the read after the end is done', async () => {
		const rig = cacheRig();
		const iterator = rig.wrapped(request());
		const reads = [iterator.next(), iterator.next(), iterator.next()];
		await rig.started(1);

		rig.calls[0].stream.push(textDelta('a'));
		rig.calls[0].stream.push(textDelta('b'));
		rig.calls[0].stream.push(doneEvent());
		const results = await Promise.all(reads);
		const after = await iterator.next();

		expect(results.map((step) => (step.done ? 'end' : step.value.type))).toStrictEqual([
			'delta',
			'delta',
			'done'
		]);
		expect(after.done).toBe(true);
	});

	it('given an onEvent that starts the same question again on miss, when both stream, then the second joins the first flight', async () => {
		const holder: { rig?: CacheRig; inner?: Consumer } = {};
		const rig = cacheRig({
			onEvent: (event) => {
				if (event.kind === 'miss' && holder.rig && !holder.inner)
					holder.inner = consumer(holder.rig);
			}
		});
		holder.rig = rig;
		const outer = consumer(rig);
		await rig.started(1);
		await until(() => holder.inner !== undefined);
		await until(() => coalesced(rig) === 1);

		finish(rig.calls[0], ['shared']);
		await outer.finished;
		await holder.inner?.finished;

		expect(rig.calls).toHaveLength(1);
		expect(textOfEvents(holder.inner?.events ?? [])).toBe('shared');
		expect(textOfEvents(outer.events)).toBe('shared');
	});

	it('given an onEvent that closes the follower when it is told it coalesced, when the flight finishes, then the leader still completes', async () => {
		const holder: { follower?: Consumer } = {};
		const rig = cacheRig({
			onEvent: (event) => {
				if (event.kind === 'coalesced') void holder.follower?.iterator.return?.();
			}
		});
		const leader = consumer(rig);
		await rig.started(1);
		holder.follower = consumer(rig);
		await until(() => coalesced(rig) === 1);
		await settleAll();

		finish(rig.calls[0], ['fine']);
		await leader.finished;

		expect(textOfEvents(leader.events)).toBe('fine');
		expect(rig.calls[0].input.signal?.aborted).toBe(false);
		expect(rig.cache.size()).toBe(1);
	});
});

describe('withAnswerCacheStream failures and stale events', () => {
	it('given a flight that fails after a delta, when two streams read it, then both see the delta and then the same error object, nothing is stored and the next question starts fresh', async () => {
		const rig = cacheRig();
		const boom = new Error('provider down');
		const [leader, follower] = await members(rig, 2);
		rig.calls[0].stream.push(textDelta('partial'));
		await until(() => leader.events.length === 1 && follower.events.length === 1);

		rig.calls[0].stream.fail(boom);
		const outcomes = await Promise.all([leader.finished, follower.finished]);
		const next = consumer(rig);
		await rig.started(2);
		finish(rig.calls[1], ['fresh']);
		await next.finished;

		expect(outcomes).toStrictEqual([
			{ ok: false, error: boom },
			{ ok: false, error: boom }
		]);
		expect(textOfEvents(follower.events)).toBe('partial');
		expect(rig.calls).toHaveLength(2);
		expect(rig.cache.size()).toBe(1);
		expect(guard.seen).toStrictEqual([]);
	});

	it('given a flight that fails before any event, when two streams read it, then both reject with the same error and a retry is possible', async () => {
		const rig = cacheRig();
		const boom = new Error('instant');
		const [leader, follower] = await members(rig, 2);

		rig.calls[0].stream.fail(boom);
		const outcomes = await Promise.all([leader.finished, follower.finished]);

		expect(outcomes).toStrictEqual([
			{ ok: false, error: boom },
			{ ok: false, error: boom }
		]);
		expect(leader.events).toHaveLength(0);
		const retry = consumer(rig);
		await rig.started(2);
		finish(rig.calls[1], ['ok']);
		await retry.finished;
		expect(rig.cache.size()).toBe(1);
	});

	it('given a provider that ends without done, when two streams read it, then both end plainly and nothing is stored', async () => {
		const rig = cacheRig();
		const [leader, follower] = await members(rig, 2);

		rig.calls[0].stream.push(textDelta('cut'));
		rig.calls[0].stream.end();
		const outcomes = await Promise.all([leader.finished, follower.finished]);

		expect(outcomes).toStrictEqual([{ ok: true }, { ok: true }]);
		expect(typesOfEvents(follower.events)).toStrictEqual(['delta']);
		expect(rig.cache.size()).toBe(0);
	});

	it('given an aborted flight, when its provider keeps talking and then fails, then nothing is forwarded, stored or left unhandled', async () => {
		const rig = cacheRig();
		const [only] = await members(rig, 1);
		await only.iterator.return?.();
		await until(() => rig.calls[0].stream.returned === 1);

		rig.calls[0].stream.push(textDelta('ghost'));
		rig.calls[0].stream.push(doneEvent());
		rig.calls[0].stream.fail(new Error('after abort'));
		await settleAll();

		expect(rig.cache.size()).toBe(0);
		expect(kinds(rig.events)).toStrictEqual(['miss']);
		expect(only.events).toHaveLength(0);
		expect(guard.seen).toStrictEqual([]);
	});

	it('given a flight that fails after its only stream left, when the failure arrives, then it is swallowed and a new request starts fresh', async () => {
		const rig = cacheRig();
		const [only] = await members(rig, 1);
		await only.iterator.return?.();
		rig.calls[0].stream.fail(new Error('too late'));
		await settleAll();

		const fresh = consumer(rig);
		await rig.started(2);
		finish(rig.calls[1], ['ok']);
		await fresh.finished;

		expect(guard.seen).toStrictEqual([]);
		expect(rig.cache.size()).toBe(1);
	});
});

describe('withAnswerCacheStream tool events', () => {
	it('given streams on one flight, when the provider reports tool events, then every current stream sink gets them, a closed stream does not and a throwing sink does not break the rest', async () => {
		const one: GenerateToolEvent[] = [];
		const two: GenerateToolEvent[] = [];
		const three: GenerateToolEvent[] = [];
		const rig = cacheRig();
		const sinks = [
			(event: GenerateToolEvent) => {
				one.push(event);
			},
			(event: GenerateToolEvent) => {
				two.push(event);
				throw new Error('sink broke');
			},
			(event: GenerateToolEvent) => {
				three.push(event);
			}
		];
		const iterators = sinks.map((onToolEvent) => rig.wrapped(request({ onToolEvent })));
		const reads = iterators.map((iterator) => iterator.next());
		await rig.started(1);
		await until(() => coalesced(rig) === 2);
		const emit = rig.calls[0].input.onToolEvent;

		emit?.({ kind: 'tool', tool: 'lookup', ok: true });
		await iterators[2].return?.();
		emit?.({ kind: 'tool', tool: 'lookup', ok: false, code: 'BAD' });
		finish(rig.calls[0], ['done']);
		await Promise.all(reads);

		expect(one.map((event) => event.ok)).toStrictEqual([true, false]);
		expect(two.map((event) => event.ok)).toStrictEqual([true, false]);
		expect(three.map((event) => event.ok)).toStrictEqual([true]);
	});
});

describe('withAnswerCacheStream seeded interleavings', () => {
	function generator(seed: number): () => number {
		let state = seed >>> 0 || 1;
		return () => {
			state ^= state << 13;
			state >>>= 0;
			state ^= state >>> 17;
			state ^= state << 5;
			state >>>= 0;
			return state / 0x100000000;
		};
	}

	it.each(Array.from({ length: 24 }, (_, index) => [index + 1]))(
		'given seed %i, when streams join, leave, push and finish in a random order, then provider calls, aborts, stores and replies match the model',
		async (seed) => {
			const random = generator(seed * 7919);
			const rig = cacheRig();
			const model = {
				calls: 0,
				coalesced: 0,
				active: [] as Consumer[],
				stored: 0,
				texts: {} as Record<number, string>,
				aborted: [] as number[],
				finished: [] as number[],
				signals: [] as AbortSignal[]
			};
			const everyone: Array<{ one: Consumer; call: number; ended: 'finished' | 'left' | null }> =
				[];
			const state: { flight: { call: number; text: string } | null } = { flight: null };

			const join = async () => {
				const one = consumer(rig, true);
				if (!state.flight) {
					state.flight = { call: model.calls, text: '' };
					model.calls += 1;
					await until(() => rig.calls.length === model.calls);
				} else {
					model.coalesced += 1;
					await until(() => coalesced(rig) === model.coalesced);
				}
				everyone.push({ one, call: state.flight.call, ended: null });
				model.active.push(one);
			};
			const leave = async () => {
				const index = Math.floor(random() * model.active.length);
				const [target] = model.active.splice(index, 1);
				const record = everyone.find((entry) => entry.one === target);
				if (record) record.ended = 'left';
				if (random() < 0.5) await target.iterator.return?.();
				else target.controller?.abort(new Error('seeded'));
				if (model.active.length === 0 && state.flight) {
					model.aborted.push(state.flight.call);
					state.flight = null;
					await until(() => rig.calls[model.calls - 1].stream.returned === 1);
				}
			};

			for (let step = 0; step < 14; step += 1) {
				const roll = random();
				if (roll < 0.35 && everyone.length < 9) await join();
				else if (roll < 0.6 && model.active.length > 0) await leave();
				else if (roll < 0.85 && state.flight) {
					rig.calls[state.flight.call].stream.push(textDelta('x'));
					state.flight.text += 'x';
					await settleAll();
				} else if (state.flight && state.flight.text) {
					const current = state.flight;
					rig.calls[current.call].stream.push(doneEvent());
					await Promise.all(
						everyone
							.filter((entry) => entry.call === current.call && entry.ended === null)
							.map((entry) => entry.one.finished)
					);
					for (const entry of everyone) {
						if (entry.call === current.call && entry.ended === null) entry.ended = 'finished';
					}
					model.finished.push(current.call);
					model.texts[current.call] = current.text;
					model.stored += 1;
					model.active = [];
					state.flight = null;
					expect(rig.cache.size()).toBe(1);
					rig.cache.clear();
				}
			}
			if (state.flight) {
				const current = state.flight;
				for (const target of [...model.active]) await target.iterator.return?.();
				await until(() => rig.calls[current.call].stream.returned === 1);
				model.aborted.push(current.call);
			}
			await settleAll();

			expect(rig.calls).toHaveLength(model.calls);
			rig.calls.forEach((call, index) => {
				expect(call.input.signal?.aborted, `call ${index} aborted`).toBe(
					model.aborted.includes(index)
				);
			});
			expect(kinds(rig.events).filter((kind) => kind === 'stored')).toHaveLength(model.stored);
			expect(coalesced(rig)).toBe(model.coalesced);
			for (const entry of everyone) {
				if (entry.ended === 'finished') {
					expect(textOfEvents(entry.one.events)).toBe(model.texts[entry.call]);
					expect(typesOfEvents(entry.one.events).at(-1)).toBe('done');
				}
				if (entry.one.controller) expect(listeners(entry.one.controller.signal)).toBe(0);
			}
			expect(guard.seen).toStrictEqual([]);
		}
	);
});
