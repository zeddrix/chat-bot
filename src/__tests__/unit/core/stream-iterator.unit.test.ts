import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createStreamIterator } from '../../../lib/core/stream-iterator.js';
import { deferred, flush } from './stream-harness.js';

interface Probe {
	source: AsyncGenerator<number, void, undefined>;
	gates: Array<ReturnType<typeof deferred<void>>>;
	state: { running: number; peak: number; finallyRuns: number; started: number };
}

function gated(values: number[]): Probe {
	const gates = values.map(() => deferred<void>());
	const state = { running: 0, peak: 0, finallyRuns: 0, started: 0 };
	async function* source(): AsyncGenerator<number, void, undefined> {
		try {
			for (const [index, value] of values.entries()) {
				state.started += 1;
				state.running += 1;
				state.peak = Math.max(state.peak, state.running);
				await gates[index]?.promise;
				state.running -= 1;
				yield value;
			}
		} finally {
			state.finallyRuns += 1;
		}
	}
	return { source: source(), gates, state };
}

const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => {
	unhandled.push(reason);
};

beforeEach(() => {
	unhandled.length = 0;
	process.on('unhandledRejection', onUnhandled);
});

afterEach(() => {
	process.off('unhandledRejection', onUnhandled);
});

describe('createStreamIterator', () => {
	it('given a source with three values, when iterated with for await, then the values arrive in order and the iterator is its own iterable', async () => {
		const probe = gated([1, 2, 3]);
		for (const gate of probe.gates) gate.resolve();
		const onClose = vi.fn();
		const iterator = createStreamIterator(probe.source, onClose);

		const seen: number[] = [];
		for await (const value of iterator) seen.push(value);

		expect(seen).toStrictEqual([1, 2, 3]);
		expect(iterator[Symbol.asyncIterator]()).toBe(iterator);
		expect(onClose).not.toHaveBeenCalled();
		expect(probe.state.finallyRuns).toBe(1);
	});

	it('given a consumer that breaks out of for await, when the loop ends, then the source is returned once and onClose runs once', async () => {
		const probe = gated([1, 2, 3]);
		for (const gate of probe.gates) gate.resolve();
		const onClose = vi.fn();
		const iterator = createStreamIterator(probe.source, onClose);

		for await (const value of iterator) {
			if (value === 2) break;
		}
		await flush();

		expect(onClose).toHaveBeenCalledTimes(1);
		expect(probe.state.finallyRuns).toBe(1);
		expect(await iterator.next()).toStrictEqual({ done: true, value: undefined });
	});

	it('given three overlapping next calls, when the source is slow, then they resolve in order and the source never runs two reads at once', async () => {
		const probe = gated([1, 2, 3]);
		const iterator = createStreamIterator(probe.source, vi.fn());

		const first = iterator.next();
		const second = iterator.next();
		const third = iterator.next();
		for (const gate of probe.gates) gate.resolve();

		expect([await first, await second, await third]).toStrictEqual([
			{ done: false, value: 1 },
			{ done: false, value: 2 },
			{ done: false, value: 3 }
		]);
		expect(probe.state.peak).toBe(1);
	});

	it('given a pending read, when return is called, then it resolves at once, the pending next resolves done and onClose runs once', async () => {
		const probe = gated([1, 2]);
		const onClose = vi.fn();
		const iterator = createStreamIterator(probe.source, onClose);

		const pending = iterator.next();
		await flush();
		const closed = await iterator.return?.('bye');

		expect(closed).toStrictEqual({ done: true, value: 'bye' });
		expect(await pending).toStrictEqual({ done: true, value: undefined });
		expect(onClose).toHaveBeenCalledTimes(1);
		probe.gates[0]?.resolve();
		await flush(30);
		expect(probe.state.finallyRuns).toBe(1);
		expect(probe.state.started).toBe(1);
	});

	it('given a pending read that never settles, when return is called, then the consumer is not held', async () => {
		const probe = gated([1]);
		const iterator = createStreamIterator(probe.source, vi.fn());
		const pending = iterator.next();
		await flush();

		const closed = await iterator.return?.();

		expect(closed?.done).toBe(true);
		expect(await pending).toStrictEqual({ done: true, value: undefined });
	});

	it('given repeated and overlapping return calls, when they run, then every call resolves done and onClose runs once', async () => {
		const probe = gated([1]);
		const onClose = vi.fn();
		const iterator = createStreamIterator(probe.source, onClose);
		const pending = iterator.next();
		await flush();

		const results = await Promise.all([
			iterator.return?.(),
			iterator.return?.(),
			iterator.return?.()
		]);
		const later = await iterator.return?.();

		expect(results.every((result) => result?.done === true)).toBe(true);
		expect(later?.done).toBe(true);
		expect(await pending).toStrictEqual({ done: true, value: undefined });
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it('given a closed iterator, when next is called again, then it resolves done without touching the source', async () => {
		const probe = gated([1, 2]);
		probe.gates.forEach((gate) => gate.resolve());
		const iterator = createStreamIterator(probe.source, vi.fn());
		await iterator.next();
		await iterator.return?.();

		const after = await Promise.all([iterator.next(), iterator.next()]);

		expect(after).toStrictEqual([
			{ done: true, value: undefined },
			{ done: true, value: undefined }
		]);
		expect(probe.state.started).toBe(1);
	});

	it('given a closed iterator, when next is called, then the source is never asked for another value', async () => {
		const probe = gated([1, 2]);
		probe.gates.forEach((gate) => gate.resolve());
		const next = vi.spyOn(probe.source, 'next');
		const iterator = createStreamIterator(probe.source, vi.fn());
		await iterator.next();
		await iterator.return?.();
		const asked = next.mock.calls.length;

		await iterator.next();
		await iterator.next();

		expect(next.mock.calls.length).toBe(asked);
	});

	it('given a source that does not queue its own reads, when three next calls overlap, then the iterator asks it one read at a time', async () => {
		const gates: Array<ReturnType<typeof deferred<IteratorResult<number, void>>>> = [];
		const state = { running: 0, peak: 0, calls: 0 };
		const source = {
			next: () => {
				state.calls += 1;
				state.running += 1;
				state.peak = Math.max(state.peak, state.running);
				const gate = deferred<IteratorResult<number, void>>();
				gates.push(gate);
				return gate.promise.finally(() => {
					state.running -= 1;
				});
			},
			return: () => Promise.resolve({ done: true as const, value: undefined }),
			throw: (error: unknown) => Promise.reject(error),
			[Symbol.asyncIterator]() {
				return this;
			}
		} as unknown as AsyncGenerator<number, void, undefined>;
		const iterator = createStreamIterator(source, vi.fn());

		const all = Promise.all([iterator.next(), iterator.next(), iterator.next()]);
		for (let index = 0; index < 3; index += 1) {
			await flush(20);
			expect(state.calls).toBe(index + 1);
			gates[index]?.resolve({ done: false, value: index });
		}

		expect((await all).map((result) => result.value)).toStrictEqual([0, 1, 2]);
		expect(state.peak).toBe(1);
	});

	it('given a source that already finished, when return is called, then onClose does not run', async () => {
		const probe = gated([1]);
		probe.gates[0]?.resolve();
		const onClose = vi.fn();
		const iterator = createStreamIterator(probe.source, onClose);
		await iterator.next();
		await iterator.next();

		await iterator.return?.();

		expect(onClose).not.toHaveBeenCalled();
	});

	it('given a source that throws, when next is called, then it rejects once and later calls are done', async () => {
		async function* failing(): AsyncGenerator<number, void, undefined> {
			yield 1;
			throw new Error('boom');
		}
		const iterator = createStreamIterator(failing(), vi.fn());

		expect(await iterator.next()).toStrictEqual({ done: false, value: 1 });
		await expect(iterator.next()).rejects.toThrow('boom');
		expect(await iterator.next()).toStrictEqual({ done: true, value: undefined });
	});

	it('given a pending read that rejects after return, when it settles, then nothing is unhandled', async () => {
		const gate = deferred<number>();
		async function* source(): AsyncGenerator<number, void, undefined> {
			yield await gate.promise;
		}
		const iterator = createStreamIterator(source(), vi.fn());
		const pending = iterator.next();
		await flush();
		await iterator.return?.();

		gate.reject(new Error('late'));
		await flush(30);

		expect(await pending).toStrictEqual({ done: true, value: undefined });
		expect(unhandled).toStrictEqual([]);
	});

	it('given throw is called, when the iterator closes, then the error is rethrown to the caller and onClose runs once', async () => {
		const probe = gated([1]);
		const onClose = vi.fn();
		const iterator = createStreamIterator(probe.source, onClose);

		await expect(iterator.throw?.(new Error('stop'))).rejects.toThrow('stop');

		expect(onClose).toHaveBeenCalledTimes(1);
		expect(await iterator.next()).toStrictEqual({ done: true, value: undefined });
	});

	it('given an onClose that throws, when return is called, then the iterator still closes', async () => {
		const probe = gated([1]);
		const iterator = createStreamIterator(probe.source, () => {
			throw new Error('hook');
		});
		const pending = iterator.next();
		await flush();

		const closed = await iterator.return?.();

		expect(closed?.done).toBe(true);
		expect(await pending).toStrictEqual({ done: true, value: undefined });
	});
});
