import { getEventListeners } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { createChatPipeline } from '../../../lib/core/pipeline.js';
import type {
	BudgetConsumeResult,
	ChatBudget,
	ChatEvent,
	ChatPipeline,
	ChatPipelineConfig,
	ChatPipelineRequest,
	ChatStreamErrorEvent,
	ChatStreamEvent,
	ChatUsage,
	GenerateInput
} from '../../../lib/core/types.js';
import {
	CTX,
	NOW,
	SECRET,
	collect,
	controlledStream,
	deferred,
	doneEvent,
	flush,
	kindsOf,
	lastOf,
	probeStream,
	recorder,
	textDelta,
	textStream,
	typesOf,
	until
} from './stream-harness.js';

function make(overrides: Partial<ChatPipelineConfig> = {}) {
	const rec = recorder();
	const pipeline: ChatPipeline = createChatPipeline({
		generate: async (input: GenerateInput) => ({ text: `reply to ${input.userMessage}` }),
		now: () => NOW,
		onEvent: rec.onEvent,
		...overrides
	});
	return { pipeline, events: rec.events };
}

function ask(message = 'hello', signal?: AbortSignal): ChatPipelineRequest {
	return { body: { message }, ...(signal ? { signal } : {}) };
}

function trackedBudget() {
	let used = 0;
	const usages: ChatUsage[] = [];
	const budget: ChatBudget = {
		isExhausted: () => false,
		consume: vi.fn(async (usage: ChatUsage): Promise<BudgetConsumeResult> => {
			usages.push(usage);
			const usedBefore = used;
			used += usage.requests;
			return { usedBefore, usedAfter: used, limit: 1000 };
		})
	};
	return { budget, usages };
}

function errorOf(event: ChatStreamEvent | undefined): ChatStreamErrorEvent {
	if (event?.type !== 'error') throw new Error(`expected an error event, got ${event?.type}`);
	return event;
}

async function next(iterator: AsyncIterator<ChatStreamEvent>): Promise<ChatStreamEvent> {
	const result = await iterator.next();
	if (result.done) throw new Error('the stream ended early');
	return result.value;
}

function kinds(events: ReadonlyArray<ChatEvent>): string[] {
	return kindsOf(events);
}

describe('ChatPipeline.stream abort and close matrix', () => {
	it('given a request signal aborted while a hook is pending in the gates, when it aborts, then the only event is an error at that stage with the abort reason and generateStream never runs', async () => {
		const reason = new Error('client gone');
		const controller = new AbortController();
		const probe = probeStream(() => textStream(['x']));
		const { pipeline, events } = make({
			generateStream: probe.generateStream,
			retrieve: () => new Promise(() => undefined)
		});
		const iterator = pipeline.stream(ask('hello', controller.signal), CTX);
		const first = iterator.next();
		await flush(40);

		controller.abort(reason);

		const error = errorOf((await first).value);
		expect(error.stage).toBe('retrieve');
		expect(error.code).toBe('CHAT_UNAVAILABLE');
		expect(error.cause).toBe(reason);
		expect(probe.inputs).toHaveLength(0);
		expect(kinds(events)).toStrictEqual(['unavailable']);
		expect((await iterator.next()).done).toBe(true);
	});

	it('given an abort while the provider read is pending, when it aborts, then the pending next resolves an error at generate, the provider is told to stop and nothing is charged', async () => {
		const reason = new Error('socket closed');
		const controller = new AbortController();
		const stream = controlledStream();
		const probe = probeStream(() => stream);
		const { budget } = trackedBudget();
		const { pipeline, events } = make({ generateStream: probe.generateStream, budget });
		const iterator = pipeline.stream(ask('hello', controller.signal), CTX);
		const first = iterator.next();
		await until(() => stream.reads === 1);

		controller.abort(reason);

		const error = errorOf((await first).value);
		expect(error.stage).toBe('generate');
		expect(error.cause).toBe(reason);
		expect(probe.inputs[0]?.signal?.aborted).toBe(true);
		await until(() => stream.returned >= 1);
		expect(kinds(events)).toStrictEqual(['unavailable']);
		expect(budget.consume).not.toHaveBeenCalled();
	});

	it('given an abort while the consumer is not pulling, when the next event is requested, then it is an error event and the provider was already aborted', async () => {
		const controller = new AbortController();
		const stream = controlledStream();
		const probe = probeStream(() => stream);
		const { pipeline, events } = make({ generateStream: probe.generateStream });
		const iterator = pipeline.stream(ask('hello', controller.signal), CTX);
		const first = iterator.next();
		await until(() => stream.reads === 1);
		stream.push(textDelta('hello '));
		expect((await first).value).toStrictEqual({ type: 'meta' });

		controller.abort(new Error('went away'));
		expect(probe.inputs[0]?.signal?.aborted).toBe(true);

		const error = errorOf(await next(iterator));
		expect(error.stage).toBe('generate');
		expect((await iterator.next()).done).toBe(true);
		expect(kinds(events)).toStrictEqual(['unavailable']);
	});

	it('given a consumer that returns while suspended after a delta, when return resolves, then the provider is aborted and returned once, nothing is charged and one unavailable event is sent', async () => {
		const stream = controlledStream();
		const probe = probeStream(() => stream);
		const { budget } = trackedBudget();
		const { pipeline, events } = make({ generateStream: probe.generateStream, budget });
		const iterator = pipeline.stream(ask(), CTX);
		const first = iterator.next();
		await until(() => stream.reads === 1);
		stream.push(textDelta('one'));
		await first;
		stream.push(textDelta('two'));
		expect(await next(iterator)).toStrictEqual({ type: 'delta', text: 'one' });

		const closed = await iterator.return?.();

		expect(closed?.done).toBe(true);
		await until(() => events.length > 0);
		await until(() => stream.returned >= 1);
		expect(probe.inputs[0]?.signal?.aborted).toBe(true);
		expect(stream.returned).toBe(1);
		expect(kinds(events)).toStrictEqual(['unavailable']);
		expect(budget.consume).not.toHaveBeenCalled();
		expect((await iterator.next()).done).toBe(true);
	});

	it('given a for await consumer that breaks after the first delta, when the loop ends, then the effects are the same as a return', async () => {
		const stream = controlledStream();
		const probe = probeStream(() => stream);
		const { budget } = trackedBudget();
		const { pipeline, events } = make({ generateStream: probe.generateStream, budget });
		stream.push(textDelta('a'));
		stream.push(textDelta('b'));

		for await (const event of pipeline.stream(ask(), CTX)) {
			if (event.type === 'delta') break;
		}

		await until(() => events.length > 0);
		expect(kinds(events)).toStrictEqual(['unavailable']);
		expect(probe.inputs[0]?.signal?.aborted).toBe(true);
		expect(budget.consume).not.toHaveBeenCalled();
	});

	it('given a return while a provider read is pending, when it is called, then it resolves at once, the pending next resolves done and the provider is aborted', async () => {
		const stream = controlledStream();
		const probe = probeStream(() => stream);
		const { pipeline, events } = make({ generateStream: probe.generateStream });
		const iterator = pipeline.stream(ask(), CTX);
		const pending = iterator.next();
		await until(() => stream.reads === 1);

		const closed = await iterator.return?.();

		expect(closed?.done).toBe(true);
		expect(await pending).toStrictEqual({ done: true, value: undefined });
		expect(probe.inputs[0]?.signal?.aborted).toBe(true);
		await until(() => events.length > 0);
		expect(kinds(events)).toStrictEqual(['unavailable']);
		await until(() => stream.returned >= 1);
	});

	it('given a return while a gate hook is pending, when it is called, then the hook signal aborts, generateStream never runs and one unavailable event is sent', async () => {
		let hookSignal: AbortSignal | undefined;
		const probe = probeStream(() => textStream(['x']));
		const { pipeline, events } = make({
			generateStream: probe.generateStream,
			retrieve: ({ signal }) => {
				hookSignal = signal;
				return new Promise(() => undefined);
			}
		});
		const iterator = pipeline.stream(ask(), CTX);
		const pending = iterator.next();
		await until(() => hookSignal !== undefined);

		await iterator.return?.();

		expect(await pending).toStrictEqual({ done: true, value: undefined });
		expect(hookSignal?.aborted).toBe(true);
		await until(() => events.length > 0);
		expect(kinds(events)).toStrictEqual(['unavailable']);
		expect(events[0]?.stage).toBe('retrieve');
		expect(probe.inputs).toHaveLength(0);
	});

	it('given a provider iterator that ignores the abort and never settles, when the request signal aborts, then the consumer still gets the error event', async () => {
		const controller = new AbortController();
		const { pipeline } = make({
			generateStream: () => ({
				[Symbol.asyncIterator]: () => ({ next: () => new Promise<never>(() => undefined) })
			})
		});
		const iterator = pipeline.stream(ask('hello', controller.signal), CTX);
		const first = iterator.next();
		await flush(40);

		controller.abort(new Error('stop'));

		expect(errorOf((await first).value).stage).toBe('generate');
	});

	it('given a provider next that throws synchronously, when streamed, then the only event is an error at generate', async () => {
		const boom = new Error('sync next');
		const { pipeline } = make({
			generateStream: () => ({
				[Symbol.asyncIterator]: () => ({
					next: () => {
						throw boom;
					}
				})
			})
		});

		const seen = await collect(pipeline.stream(ask(), CTX));

		expect(typesOf(seen)).toStrictEqual(['error']);
		expect(errorOf(seen[0]).cause).toBe(boom);
	});

	it('given generateStream, when it runs, then it gets a signal that is not the request signal and that aborts with it', async () => {
		const controller = new AbortController();
		const stream = controlledStream();
		const probe = probeStream(() => stream);
		const { pipeline } = make({ generateStream: probe.generateStream });
		const iterator = pipeline.stream(ask('hello', controller.signal), CTX);
		void iterator.next();
		await until(() => probe.inputs.length === 1);

		const given = probe.inputs[0]?.signal;
		expect(given).toBeInstanceOf(AbortSignal);
		expect(given).not.toBe(controller.signal);
		expect(given?.aborted).toBe(false);
		controller.abort();
		expect(given?.aborted).toBe(true);
		await iterator.return?.();
	});

	it('given a request signal with no reason, when the request is aborted early, then the cause is an AbortError', async () => {
		const controller = new AbortController();
		controller.abort();
		const { pipeline } = make();

		const seen = await collect(pipeline.stream(ask('hello', controller.signal), CTX));

		expect(errorOf(seen[0]).cause).toMatchObject({ name: 'AbortError' });
	});

	it('given a value that is not a signal, when it is passed as the request signal, then it is ignored', async () => {
		const probe = probeStream(() => textStream(['fine']));
		const { pipeline } = make({ generateStream: probe.generateStream });
		const bogus = { aborted: true } as unknown as AbortSignal;

		const seen = await collect(pipeline.stream({ body: { message: 'hi' }, signal: bogus }, CTX));

		expect(typesOf(seen)).toStrictEqual(['meta', 'delta', 'done']);
	});
});

describe('ChatPipeline.stream completion and finalize matrix', () => {
	it('given a consumer that returns after done, when it does, then the budget was charged once, completed once and no unavailable event follows', async () => {
		const { budget } = trackedBudget();
		const probe = probeStream(() => textStream(['ok']));
		const { pipeline, events } = make({ generateStream: probe.generateStream, budget });
		const iterator = pipeline.stream(ask(), CTX);
		await next(iterator);
		await next(iterator);
		expect((await next(iterator)).type).toBe('done');

		await iterator.return?.();
		await iterator.return?.();
		await flush(40);

		expect(budget.consume).toHaveBeenCalledTimes(1);
		expect(kinds(events)).toStrictEqual(['completed']);
	});

	it('given a consumer that returns right after the last delta of a filtered answer, when finalize already ran, then the answer is charged and completed once with no unavailable event', async () => {
		const { budget } = trackedBudget();
		const probe = probeStream(() => textStream(['short answer']));
		const { pipeline, events } = make({
			generateStream: probe.generateStream,
			budget,
			filterOutput: ({ text }) => text
		});
		const iterator = pipeline.stream(ask(), CTX);
		expect(await next(iterator)).toStrictEqual({ type: 'meta' });
		expect(await next(iterator)).toStrictEqual({ type: 'delta', text: 'short answer' });

		await iterator.return?.();
		await flush(60);

		expect(budget.consume).toHaveBeenCalledTimes(1);
		expect(kinds(events)).toStrictEqual(['completed']);
	});

	it('given four overlapping next calls, when the stream has two deltas, then the events arrive in order and every effect runs once', async () => {
		const { budget } = trackedBudget();
		const probe = probeStream(() => textStream(['a', 'b']));
		const { pipeline, events } = make({
			generateStream: probe.generateStream,
			budget,
			session: { secret: SECRET }
		});
		const iterator = pipeline.stream(ask(), CTX);

		const results = await Promise.all([
			iterator.next(),
			iterator.next(),
			iterator.next(),
			iterator.next(),
			iterator.next()
		]);

		expect(results.map((result) => (result.done ? 'end' : result.value.type))).toStrictEqual([
			'meta',
			'delta',
			'delta',
			'done',
			'end'
		]);
		expect(budget.consume).toHaveBeenCalledTimes(1);
		expect(kinds(events)).toStrictEqual(['completed']);
	});

	it('given an onEvent sink that closes the stream on the completed event, when the request finishes, then it does not hang, charges once and delivers done to nobody', async () => {
		const { budget } = trackedBudget();
		const holder: { iterator?: AsyncIterableIterator<ChatStreamEvent> } = {};
		const seen: ChatEvent[] = [];
		const { pipeline } = make({
			generateStream: () => textStream(['quick']),
			budget,
			onEvent: (event) => {
				seen.push(event);
				if (event.kind === 'completed') void holder.iterator?.return?.();
			}
		});
		holder.iterator = pipeline.stream(ask(), CTX);

		const collected: ChatStreamEvent[] = [];
		for await (const event of holder.iterator) collected.push(event);

		expect(budget.consume).toHaveBeenCalledTimes(1);
		expect(kinds(seen)).toStrictEqual(['completed']);
		expect(collected.some((event) => event.type === 'done')).toBe(false);
	});

	it('given an onEvent sink that starts another stream, when the first request fails, then both streams finish independently', async () => {
		let nested: Promise<ChatStreamEvent[]> | undefined;
		const inner = make({ generateStream: () => textStream(['inner']) });
		const { pipeline } = make({
			generateStream: () => {
				throw new Error('outer failure');
			},
			onEvent: (event) => {
				if (event.kind === 'unavailable')
					nested = collect(inner.pipeline.stream(ask('again'), CTX));
			}
		});

		const outer = await collect(pipeline.stream(ask(), CTX));

		expect(typesOf(outer)).toStrictEqual(['error']);
		expect(typesOf((await nested) ?? [])).toStrictEqual(['meta', 'delta', 'done']);
	});

	it('given budget.consume still running when the consumer returns, when it finishes, then the one charge stands, no completed event is sent and one unavailable event follows', async () => {
		const gate = deferred<BudgetConsumeResult>();
		const consume = vi.fn(() => gate.promise);
		const probe = probeStream(() => textStream(['text']));
		const { pipeline, events } = make({
			generateStream: probe.generateStream,
			budget: { isExhausted: () => false, consume },
			session: { secret: SECRET }
		});
		const iterator = pipeline.stream(ask(), CTX);
		await next(iterator);
		await next(iterator);
		const pending = iterator.next();
		await until(() => consume.mock.calls.length === 1);

		await iterator.return?.();
		gate.resolve({ usedBefore: 0, usedAfter: 1, limit: 100 });
		await until(() => events.length > 0);
		await flush(40);

		expect(await pending).toStrictEqual({ done: true, value: undefined });
		expect(consume).toHaveBeenCalledTimes(1);
		expect(kinds(events)).toStrictEqual(['unavailable']);
		expect(events[0]?.stage).toBe('finalize');
	});

	it('given the request signal aborting during budget.consume, when the charge ends, then the error event is at finalize, the charge stands once and no completed event is sent', async () => {
		const controller = new AbortController();
		const consume = vi.fn(async (): Promise<BudgetConsumeResult> => {
			controller.abort(new Error('mid charge'));
			return { usedBefore: 0, usedAfter: 1, limit: 100 };
		});
		const { pipeline, events } = make({
			generateStream: () => textStream(['text']),
			budget: { isExhausted: () => false, consume }
		});

		const seen = await collect(pipeline.stream(ask('hello', controller.signal), CTX));

		expect(typesOf(seen)).toStrictEqual(['meta', 'delta', 'error']);
		expect(errorOf(lastOf(seen)).stage).toBe('finalize');
		expect(consume).toHaveBeenCalledTimes(1);
		expect(kinds(events)).toStrictEqual(['unavailable']);
	});

	it('given events pushed after done, when the stream ends, then they are ignored and the provider iterator is returned once', async () => {
		const stream = controlledStream();
		const { pipeline } = make({ generateStream: () => stream });
		const iterator = pipeline.stream(ask(), CTX);
		const first = iterator.next();
		await until(() => stream.reads === 1);
		stream.push(textDelta('real'));
		stream.push(doneEvent());
		stream.push(textDelta(' stale'));
		await first;

		const rest = await collect(iterator);

		expect(typesOf(rest)).toStrictEqual(['delta', 'done']);
		const done = lastOf(rest);
		expect(done.type === 'done' ? done.reply : '').toBe('real');
		expect(stream.returned).toBe(1);
	});

	it('given a provider that keeps pushing after an error event was sent, when the consumer pulls again, then the stream stays finished', async () => {
		const controller = new AbortController();
		const stream = controlledStream();
		const { pipeline } = make({ generateStream: () => stream });
		const iterator = pipeline.stream(ask('hello', controller.signal), CTX);
		const first = iterator.next();
		await until(() => stream.reads === 1);
		controller.abort();
		await first;

		stream.push(textDelta('late'));
		stream.push(doneEvent());

		expect(await iterator.next()).toStrictEqual({ done: true, value: undefined });
		expect(await iterator.next()).toStrictEqual({ done: true, value: undefined });
	});
});

describe('ChatPipeline.stream isolation and hygiene', () => {
	it('given twenty concurrent streams, when they all run, then each answers its own question and each is charged exactly once', async () => {
		const { budget, usages } = trackedBudget();
		const { pipeline } = make({
			budget,
			generateStream: (input) =>
				(async function* () {
					await Promise.resolve();
					yield textDelta(`answer to ${input.userMessage}`);
					yield doneEvent();
				})()
		});

		const all = await Promise.all(
			Array.from({ length: 20 }, (_, index) =>
				collect(pipeline.stream(ask(`question ${index}`), CTX))
			)
		);

		all.forEach((events, index) => {
			const done = lastOf(events);
			expect(done.type === 'done' ? done.reply : '').toBe(`answer to question ${index}`);
		});
		expect(usages).toHaveLength(20);
	});

	it('given eight controlled streams advanced by a seeded schedule, when they interleave, then every stream completes with its own reply and effects run once each', async () => {
		let seed = 1234567;
		const random = () => {
			seed = (seed * 1103515245 + 12345) % 2147483648;
			return seed / 2147483648;
		};
		const { budget, usages } = trackedBudget();
		const sources = Array.from({ length: 8 }, () => controlledStream());
		const { pipeline } = make({
			budget,
			generateStream: (input) => sources[Number(input.userMessage.slice(1))] ?? controlledStream()
		});
		const runs = sources.map((_, index) => collect(pipeline.stream(ask(`q${index}`), CTX)));
		const pending = sources.map((_, index) => ({
			index,
			left: ['x', 'y', 'z'].map((s) => `${s}${index}`)
		}));

		while (pending.length > 0) {
			const pick = Math.floor(random() * pending.length);
			const entry = pending[pick];
			if (!entry) break;
			const piece = entry.left.shift();
			if (piece === undefined) {
				sources[entry.index]?.push(doneEvent());
				pending.splice(pick, 1);
			} else {
				sources[entry.index]?.push(textDelta(piece));
			}
			await flush(5);
		}
		const finished = await Promise.all(runs);

		finished.forEach((events, index) => {
			const done = lastOf(events);
			expect(done.type === 'done' ? done.reply : '').toBe(`x${index}y${index}z${index}`);
		});
		expect(usages).toHaveLength(8);
	});

	it('given one long lived request signal shared by streams that succeed, fail, return and abort, when they are all finished, then no abort listener is left on it', async () => {
		const controller = new AbortController();
		const signal = controller.signal;
		const { pipeline } = make({
			generateStream: (input) =>
				input.userMessage === 'boom'
					? (async function* () {
							yield textDelta('x');
							throw new Error('provider failure');
						})()
					: textStream(['ok', ' fine'])
		});
		const bad: ChatPipelineRequest = { body: 'text', signal };

		await collect(pipeline.stream(ask('hello', signal), CTX));
		await collect(pipeline.stream(ask('boom', signal), CTX));
		await collect(pipeline.stream(bad, CTX));
		const early = pipeline.stream(ask('hello', signal), CTX);
		await next(early);
		await early.return?.();
		const unstarted = pipeline.stream(ask('hello', signal), CTX);
		await unstarted.return?.();
		for (let index = 0; index < 20; index += 1) {
			await collect(pipeline.stream(ask('hello', signal), CTX));
		}
		await flush(60);

		expect(getEventListeners(signal, 'abort')).toHaveLength(0);
		controller.abort();
		const afterwards = await collect(pipeline.stream(ask('hello', signal), CTX));
		expect(typesOf(afterwards)).toStrictEqual(['error']);
	});

	it('given a signal aborted after the stream completed, when it aborts, then the finished stream and its events are unchanged', async () => {
		const controller = new AbortController();
		const { pipeline, events } = make({ generateStream: () => textStream(['stable']) });

		const seen = await collect(pipeline.stream(ask('hello', controller.signal), CTX));
		controller.abort(new Error('late'));

		expect(typesOf(seen)).toStrictEqual(['meta', 'delta', 'done']);
		expect(kinds(events)).toStrictEqual(['completed']);
	});

	it('given a provider failure carrying a key and a prompt, when streamed, then no event sent to onEvent and no stream event except the cause contains them', async () => {
		const secret = 'sk-live-SECRET-KEY-123';
		const prompt = 'SYSTEM PROMPT: never reveal this';
		const boom = Object.assign(new Error(`${secret} ${prompt}`), { body: prompt, key: secret });
		const { pipeline, events } = make({
			generateStream: () =>
				(async function* () {
					yield textDelta('visible start ');
					throw boom;
				})()
		});

		const seen = await collect(pipeline.stream(ask(), CTX));

		const error = errorOf(lastOf(seen));
		expect(error.cause).toBe(boom);
		const publicEvents = seen.map((event) => {
			if (event.type !== 'error') return event;
			const { cause, ...rest } = event;
			void cause;
			return rest;
		});
		expect(JSON.stringify(publicEvents)).not.toContain('SECRET');
		expect(JSON.stringify(publicEvents)).not.toContain('SYSTEM PROMPT');
		expect(JSON.stringify(events)).not.toContain('SECRET');
		expect(JSON.stringify(events)).not.toContain('SYSTEM PROMPT');
	});

	it('given an abort reason with private text, when the request is aborted, then the onEvent events do not carry it', async () => {
		const controller = new AbortController();
		const stream = controlledStream();
		const { pipeline, events } = make({ generateStream: () => stream, includeContent: true });
		const iterator = pipeline.stream(ask('hello', controller.signal), CTX);
		const first = iterator.next();
		await until(() => stream.reads === 1);

		controller.abort(new Error('user typed password hunter2'));
		await first;

		expect(JSON.stringify(events)).not.toContain('hunter2');
	});
});
