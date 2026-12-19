import { afterAll, describe, expect, it, vi } from 'vitest';
import type { ProviderStreamEvent } from '../../../lib/providers/types.js';
import {
	closableStream,
	createStreamHandle,
	emitSafely,
	forwardStream,
	hitEvents,
	openStream,
	releaseStream,
	type GenerateStreamFunction,
	type StreamHandle
} from '../../../lib/retrieval/stream-support.js';
import { controlledStream, deferred, doneEvent, textDelta, until } from '../core/stream-harness.js';
import { drain, scripted, settleAll, typesOfEvents, unhandled } from './stream-cache-harness.js';

const guard = unhandled();
afterAll(() => {
	guard.stop();
});

function counted(next: () => Promise<IteratorResult<ProviderStreamEvent>>) {
	const state = { returns: 0, nexts: 0 };
	const iterable: AsyncIterable<ProviderStreamEvent> = {
		[Symbol.asyncIterator]: () => ({
			next: () => {
				state.nexts += 1;
				return next();
			},
			return: () => {
				state.returns += 1;
				return Promise.resolve({ done: true as const, value: undefined });
			}
		})
	};
	return { iterable, state };
}

describe('createStreamHandle', () => {
	it('given a new handle, when it is read, then it is open, and close marks it closed', () => {
		const handle: StreamHandle = createStreamHandle();

		expect(handle.isClosed()).toBe(false);
		handle.close();

		expect(handle.isClosed()).toBe(true);
	});

	it('given callbacks, when the handle closes twice, then each runs once in order and a throwing one does not stop the rest', () => {
		const handle = createStreamHandle();
		const seen: string[] = [];
		handle.onClose(() => seen.push('a'));
		handle.onClose(() => {
			throw new Error('broke');
		});
		handle.onClose(() => seen.push('c'));

		handle.close();
		handle.close();

		expect(seen).toStrictEqual(['a', 'c']);
	});

	it('given a closed handle, when a callback is added, then it runs at once', () => {
		const handle = createStreamHandle();
		handle.close();
		const callback = vi.fn();

		handle.onClose(callback);

		expect(callback).toHaveBeenCalledTimes(1);
	});
});

describe('openStream and releaseStream', () => {
	it('given an async iterable, when it is opened, then its own iterator comes back', async () => {
		const iterator = openStream(scripted(['x']));

		expect((await iterator.next()).done).toBe(false);
	});

	it.each([
		['null', null],
		['a number', 42],
		['a string', 'text'],
		['an array', [1, 2]],
		['a plain object', {}],
		['a sync iterable', new Set([1])]
	])('given %s, when it is opened, then it throws a TypeError', (_name, value) => {
		expect(() => openStream(value)).toThrow(TypeError);
	});

	it('given an iterator, when it is released, then return is called once per release and nothing else happens', () => {
		const { iterable, state } = counted(() => new Promise(() => undefined));
		const iterator = openStream(iterable);

		releaseStream(iterator);

		expect(state.returns).toBe(1);
		expect(state.nexts).toBe(0);
	});

	it('given no iterator, an iterator without return, a return that throws and one that rejects, when released, then nothing throws and nothing is unhandled', async () => {
		releaseStream(undefined);
		releaseStream({ next: () => Promise.resolve({ done: true as const, value: undefined }) });
		releaseStream({
			next: () => Promise.resolve({ done: true as const, value: undefined }),
			return: () => {
				throw new Error('sync');
			}
		});
		releaseStream({
			next: () => Promise.resolve({ done: true as const, value: undefined }),
			return: () => Promise.reject(new Error('async'))
		});
		await settleAll();

		expect(guard.seen).toStrictEqual([]);
	});
});

describe('forwardStream', () => {
	it('given a provider with three events, when forwarded, then they come out in order and the provider is not returned after its natural end', async () => {
		const handle = createStreamHandle();
		const source = controlledStream();
		source.push(textDelta('a'));
		source.push(textDelta('b'));
		source.push(doneEvent());
		source.end();

		const events = await drain(forwardStream(() => source, handle));

		expect(typesOfEvents(events)).toStrictEqual(['delta', 'delta', 'done']);
		expect(source.returned).toBe(0);
		expect(handle.isClosed()).toBe(false);
	});

	it('given a handle that is already closed, when forwarded, then the provider function is never called', async () => {
		const handle = createStreamHandle();
		handle.close();
		const start = vi.fn(() => scripted(['x']));

		const events = await drain(forwardStream(start, handle));

		expect(events).toStrictEqual([]);
		expect(start).not.toHaveBeenCalled();
	});

	it('given a handle that closes while the provider function is pending, when it resolves later, then the late iterator is returned and nothing is forwarded', async () => {
		const handle = createStreamHandle();
		const gate = deferred<AsyncIterable<ProviderStreamEvent>>();
		const { iterable, state } = counted(() =>
			Promise.resolve({ done: false, value: textDelta('ghost') })
		);
		const reading = drain(forwardStream(() => gate.promise, handle));

		handle.close();
		gate.resolve(iterable);

		expect(await reading).toStrictEqual([]);
		expect(state.returns).toBe(1);
		expect(state.nexts).toBe(0);
	});

	it('given a provider function that throws or a provider that fails, when forwarded, then the error reaches the consumer and the provider is not returned', async () => {
		const boom = new Error('boom');
		const handle = createStreamHandle();
		const failing = counted(() => Promise.reject(boom));

		const outcomes = await Promise.all([
			drain(
				forwardStream(() => {
					throw boom;
				}, handle)
			).then(
				() => 'ok',
				(error: unknown) => error
			),
			drain(forwardStream(() => failing.iterable, handle)).then(
				() => 'ok',
				(error: unknown) => error
			)
		]);

		expect(outcomes).toStrictEqual([boom, boom]);
		expect(failing.state.returns).toBe(0);
	});

	it('given a consumer that stops between events, when the generator is returned, then the provider is returned once', async () => {
		const handle = createStreamHandle();
		const source = counted(() => Promise.resolve({ done: false, value: textDelta('x') }));
		const generator = forwardStream(() => source.iterable, handle);

		await generator.next();
		await generator.return(undefined);

		expect(source.state.returns).toBe(1);
		expect(handle.isClosed()).toBe(true);
	});
});

describe('hitEvents, emitSafely and closableStream', () => {
	it('given a text, when the hit events are built, then they are one delta and one done named after the provider, and an empty text gives only done', () => {
		const first = hitEvents('Open billing.', 'faq');
		const second = hitEvents('Open billing.', 'faq');

		expect(first).toStrictEqual([
			{ type: 'delta', text: 'Open billing.' },
			{ type: 'done', provider: 'faq', model: 'faq' }
		]);
		expect(first).not.toBe(second);
		expect(hitEvents('', 'answer-cache')).toStrictEqual([
			{ type: 'done', provider: 'answer-cache', model: 'answer-cache' }
		]);
	});

	it('given handlers that return, throw or reject and no handler, when events are emitted, then the event is delivered and nothing escapes', async () => {
		const seen: string[] = [];

		emitSafely((event: string) => void seen.push(event), 'plain');
		emitSafely((event: string) => {
			seen.push(event);
			throw new Error('sync');
		}, 'throws');
		emitSafely((event: string) => {
			seen.push(event);
			return Promise.reject(new Error('async'));
		}, 'rejects');
		emitSafely<string>(undefined, 'nobody');
		await settleAll();

		expect(seen).toStrictEqual(['plain', 'throws', 'rejects']);
		expect(guard.seen).toStrictEqual([]);
	});

	it('given a body and a handle, when the stream is read, then the events come out and return during a pending read closes the handle once and resolves at once', async () => {
		const handle = createStreamHandle();
		const closed = vi.fn();
		handle.onClose(closed);
		const gate = deferred<void>();
		const body = (async function* (): AsyncGenerator<ProviderStreamEvent, void, undefined> {
			yield textDelta('first');
			await gate.promise;
			yield textDelta('never');
		})();
		const iterator = closableStream(body, handle);

		const first = await iterator.next();
		const pending = iterator.next();
		await until(() => true);
		const result = await iterator.return?.();
		const after = await pending;
		const again = await iterator.return?.();
		gate.resolve();
		await settleAll();

		expect(first).toStrictEqual({ done: false, value: textDelta('first') });
		expect(result?.done).toBe(true);
		expect(after.done).toBe(true);
		expect(again?.done).toBe(true);
		expect(closed).toHaveBeenCalledTimes(1);
		expect(handle.isClosed()).toBe(true);
	});

	it('given a generate stream function type, when a provider function is typed with it, then both sync and promised iterables fit', async () => {
		const sync: GenerateStreamFunction = () => scripted(['a']);
		const promised: GenerateStreamFunction = () => Promise.resolve(scripted(['b']));
		const input = {
			messages: [],
			userMessage: 'q',
			history: [],
			documents: [],
			ctx: { userId: 'u', clientId: 'c' }
		};

		expect(typesOfEvents(await drain(await sync(input)))).toStrictEqual(['delta', 'done']);
		expect(typesOfEvents(await drain(await promised(input)))).toStrictEqual(['delta', 'done']);
	});
});
