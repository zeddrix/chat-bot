import { afterAll, describe, expect, it, vi } from 'vitest';
import { createChatPipeline } from '../../../lib/core/pipeline.js';
import type {
	BudgetConsumeResult,
	ChatBudget,
	ChatEvent,
	ChatPipelineConfig,
	ChatPipelineRequest,
	ChatStreamDoneEvent,
	ChatStreamEvent,
	ChatUsage,
	GenerateInput
} from '../../../lib/core/types.js';
import type { ProviderStreamEvent } from '../../../lib/providers/types.js';
import { createMemoryAnswerCache, withAnswerCache } from '../../../lib/retrieval/answer-cache.js';
import { createFaqMatcher, withFaqShortCircuit } from '../../../lib/retrieval/faq.js';
import { withAnswerCacheStream } from '../../../lib/retrieval/stream-cache.js';
import { withFaqShortCircuitStream } from '../../../lib/retrieval/stream-faq.js';
import * as server from '../../../lib/server.js';
import {
	CTX,
	NOW,
	SECRET,
	collect,
	controlledStream,
	doneEvent,
	lastOf,
	probeStream,
	textDelta,
	textOf,
	textStream,
	typesOf,
	usageEvent,
	until
} from '../core/stream-harness.js';
import { settleAll, unhandled } from './stream-cache-harness.js';

const guard = unhandled();
afterAll(() => {
	guard.stop();
});

const FAQ = createFaqMatcher([
	{ id: 'reset', question: 'How do I reset my password?', answer: 'Use the reset link.' }
]);

function ask(message: string, extra: Record<string, unknown> = {}): ChatPipelineRequest {
	return { body: { message, ...extra } };
}

function doneOf(events: ReadonlyArray<ChatStreamEvent>): ChatStreamDoneEvent {
	const last = lastOf(events);
	if (last.type !== 'done') throw new Error(`expected done, got ${last.type}`);
	return last;
}

function budgetRig() {
	const usages: ChatUsage[] = [];
	let used = 0;
	const budget: ChatBudget = {
		isExhausted: () => false,
		consume: vi.fn(async (usage: ChatUsage): Promise<BudgetConsumeResult> => {
			usages.push(usage);
			const usedBefore = used;
			used += usage.requests;
			return { usedBefore, usedAfter: used, limit: 100 };
		})
	};
	return { budget, usages };
}

function streamPipeline(overrides: Partial<ChatPipelineConfig> = {}) {
	const events: ChatEvent[] = [];
	const pipeline = createChatPipeline({
		generate: async () => {
			throw new Error('generate must not run when generateStream is configured');
		},
		now: () => NOW,
		onEvent: (event) => {
			events.push(event);
		},
		...overrides
	});
	return { pipeline, events };
}

describe('ChatPipeline.stream with generateStream behind the stream wrappers', () => {
	it('given an answer cache around generateStream, when the same question streams twice, then the first is live and stored and the second is meta, one delta and done with no provider call', async () => {
		const probe = probeStream(() => textStream(['Open ', 'billing.'], [usageEvent(4, 6)]));
		const cache = createMemoryAnswerCache();
		const { budget, usages } = budgetRig();
		const { pipeline } = streamPipeline({
			budget,
			generateStream: withAnswerCacheStream(probe.generateStream, {
				cache,
				ttlMs: 60_000,
				corpusVersion: 'v1'
			})
		});

		const first = await collect(pipeline.stream(ask('where is billing'), CTX));
		const second = await collect(pipeline.stream(ask('Where is billing?'), CTX));

		expect(typesOf(first)).toStrictEqual(['meta', 'delta', 'delta', 'done']);
		expect(typesOf(second)).toStrictEqual(['meta', 'delta', 'done']);
		expect(doneOf(first).reply).toBe('Open billing.');
		expect(doneOf(second).reply).toBe('Open billing.');
		expect(doneOf(second).userMessage).toBe('Where is billing?');
		expect(probe.inputs).toHaveLength(1);
		expect(cache.size()).toBe(1);
		expect(usages).toStrictEqual([
			{ requests: 1, inputTokens: 4, outputTokens: 6 },
			{ requests: 1 }
		]);
	});

	it('given an FAQ in front of generateStream, when a matching question streams, then it is meta, one delta and done and the provider is never called', async () => {
		const probe = probeStream(() => textStream(['model answer']));
		const { pipeline } = streamPipeline({
			generateStream: withFaqShortCircuitStream(probe.generateStream, FAQ)
		});

		const hit = await collect(pipeline.stream(ask('how do i reset my password'), CTX));
		const miss = await collect(pipeline.stream(ask('something else entirely'), CTX));

		expect(typesOf(hit)).toStrictEqual(['meta', 'delta', 'done']);
		expect(doneOf(hit).reply).toBe('Use the reset link.');
		expect(doneOf(miss).reply).toBe('model answer');
		expect(probe.inputs).toHaveLength(1);
	});

	it('given a stack of FAQ, cache and model, when questions repeat, then the order is FAQ first, cache second and model last', async () => {
		const probe = probeStream(() => textStream(['model answer']));
		const cacheEvents: string[] = [];
		const stack = withFaqShortCircuitStream(
			withAnswerCacheStream(probe.generateStream, {
				cache: createMemoryAnswerCache(),
				ttlMs: 60_000,
				corpusVersion: 'v1',
				onEvent: (event) => void cacheEvents.push(event.kind)
			}),
			FAQ
		);
		const { pipeline } = streamPipeline({ generateStream: stack });

		await collect(pipeline.stream(ask('how do i reset my password'), CTX));
		await collect(pipeline.stream(ask('what is the weather'), CTX));
		await collect(pipeline.stream(ask('what is the weather'), CTX));

		expect(cacheEvents).toStrictEqual(['miss', 'stored', 'hit']);
		expect(probe.inputs).toHaveLength(1);
	});

	it('given the same requests, when they run through handle with the generate wrappers and through stream with the stream wrappers, then the replies, the remaining count, the documents and the events are identical', async () => {
		const questions = [
			'how do i reset my password',
			'what is the weather',
			'What is the weather?',
			'something else entirely',
			'how do i reset my password'
		];
		const limiters = [{ name: 'minute', consume: () => ({ allowed: true, remaining: 7 }) }];
		const options = { ttlMs: 60_000, corpusVersion: 'v1' };

		const viaHandle = streamPipeline({
			limiters,
			generate: withFaqShortCircuit(
				withAnswerCache(async (input: GenerateInput) => ({ text: `model: ${input.userMessage}` }), {
					cache: createMemoryAnswerCache(),
					...options
				}),
				FAQ
			)
		});
		const viaStream = streamPipeline({
			limiters,
			generateStream: withFaqShortCircuitStream(
				withAnswerCacheStream((input) => textStream([`model: ${input.userMessage}`]), {
					cache: createMemoryAnswerCache(),
					...options
				}),
				FAQ
			)
		});

		const expected: unknown[] = [];
		const actual: unknown[] = [];
		for (const question of questions) {
			const result = await viaHandle.pipeline.handle(ask(question), CTX);
			if (!result.ok) throw new Error('handle failed');
			expected.push({
				reply: result.reply,
				userMessage: result.userMessage,
				remaining: result.remaining,
				documents: result.documents
			});
			const done = doneOf(await collect(viaStream.pipeline.stream(ask(question), CTX)));
			actual.push({
				reply: done.reply,
				userMessage: done.userMessage,
				remaining: done.remaining,
				documents: done.documents
			});
		}

		expect(actual).toStrictEqual(expected);
		const kindsOf = (list: ChatEvent[]) => list.map((event) => event.kind);
		expect(kindsOf(viaStream.events)).toStrictEqual(kindsOf(viaHandle.events));
	});

	it('given a filterOutput, when a stored raw answer is served again, then the cache holds the raw text and every reply and every delta is the filtered text', async () => {
		const cache = createMemoryAnswerCache();
		const probe = probeStream(() => textStream(['The SECRET ', 'is here.']));
		const { pipeline } = streamPipeline({
			filterOutput: ({ text }) => text.replaceAll('SECRET', '[x]'),
			generateStream: withAnswerCacheStream(probe.generateStream, {
				cache,
				ttlMs: 60_000,
				corpusVersion: 'v1'
			})
		});

		const first = await collect(pipeline.stream(ask('tell me'), CTX));
		const second = await collect(pipeline.stream(ask('tell me'), CTX));

		expect(doneOf(first).reply).toBe('The [x] is here.');
		expect(doneOf(second).reply).toBe('The [x] is here.');
		expect(textOf(first)).not.toContain('SECRET');
		expect(textOf(second)).toBe('The [x] is here.');
		expect(textOf(second)).not.toContain('SECRET');
		expect(await cache.get(await keyFor('tell me'))).toBe('The SECRET is here.');
		expect(probe.inputs).toHaveLength(1);
	});

	it('given a long stored answer and the default hold back, when it is served again, then the deltas never run ahead of what the final reply holds and they join to it', async () => {
		const long = `${'Alpha beta gamma. '.repeat(80)}END`;
		const probe = probeStream(() => textStream([long]));
		const { pipeline } = streamPipeline({
			filterOutput: ({ text }) => text.replace('END', 'end'),
			generateStream: withAnswerCacheStream(probe.generateStream, {
				cache: createMemoryAnswerCache(),
				ttlMs: 60_000,
				corpusVersion: 'v1'
			})
		});
		await collect(pipeline.stream(ask('long one'), CTX));

		const events = await collect(pipeline.stream(ask('long one'), CTX));

		const reply = doneOf(events).reply;
		expect(reply.endsWith('end')).toBe(true);
		expect(textOf(events)).toBe(reply);
		let seen = '';
		for (const event of events) {
			if (event.type !== 'delta') continue;
			seen += event.text;
			expect(reply.startsWith(seen)).toBe(true);
		}
	});

	it('given two concurrent pipeline streams of one question, when the provider answers, then one provider call serves both and the answer is cached', async () => {
		const live = controlledStream();
		const probe = probeStream(() => live);
		const cache = createMemoryAnswerCache();
		const cacheEvents: string[] = [];
		const { pipeline } = streamPipeline({
			generateStream: withAnswerCacheStream(probe.generateStream, {
				cache,
				ttlMs: 60_000,
				corpusVersion: 'v1',
				onEvent: (event) => void cacheEvents.push(event.kind)
			})
		});

		const both = Promise.all([
			collect(pipeline.stream(ask('how long is the trial'), CTX)),
			collect(pipeline.stream(ask('how long is the trial'), CTX))
		]);
		await until(() => cacheEvents.includes('coalesced'));
		live.push(textDelta('Fourteen '));
		live.push(textDelta('days.'));
		live.push(doneEvent());
		const [one, two] = await both;

		expect(probe.inputs).toHaveLength(1);
		expect(doneOf(one).reply).toBe('Fourteen days.');
		expect(doneOf(two).reply).toBe('Fourteen days.');
		expect(typesOf(two)).toStrictEqual(typesOf(one));
		expect(cache.size()).toBe(1);
	});

	it('given two pipeline streams on one flight, when the first consumer leaves, then the second completes and the answer is cached; when both leave, the provider is aborted and nothing is cached', async () => {
		const run = async (leavers: number) => {
			const live = controlledStream();
			const probe = probeStream(() => live);
			const cache = createMemoryAnswerCache();
			const cacheEvents: string[] = [];
			const { pipeline, events } = streamPipeline({
				generateStream: withAnswerCacheStream(probe.generateStream, {
					cache,
					ttlMs: 60_000,
					corpusVersion: 'v1',
					onEvent: (event) => void cacheEvents.push(event.kind)
				})
			});
			const first = pipeline.stream(ask('how long is the trial'), CTX);
			const second = pipeline.stream(ask('how long is the trial'), CTX);
			const reads = [first.next(), second.next()];
			await until(() => cacheEvents.includes('coalesced'));
			live.push(textDelta('Fourteen '));
			await Promise.all(reads);

			await first.return?.();
			if (leavers === 2) await second.return?.();
			live.push(textDelta('days.'));
			live.push(doneEvent());
			const rest: ChatStreamEvent[] = [];
			if (leavers === 1) {
				for (;;) {
					const step = await second.next();
					if (step.done) break;
					rest.push(step.value);
				}
			}
			await settleAll();
			return { rest, cache, live, events, probe };
		};

		const one = await run(1);
		const two = await run(2);

		expect(doneOf(one.rest).reply).toBe('Fourteen days.');
		expect(one.cache.size()).toBe(1);
		expect(one.live.returned).toBe(1);
		expect(two.cache.size()).toBe(0);
		expect(two.live.returned).toBe(1);
		expect(two.events.map((event) => event.kind)).toStrictEqual(['unavailable', 'unavailable']);
		expect(guard.seen).toStrictEqual([]);
	});

	it('given a request signal that aborts mid stream, when the wrapper streams for it, then the pipeline reports an error, nothing is cached and the provider is returned', async () => {
		const live = controlledStream();
		const probe = probeStream(() => live);
		const cache = createMemoryAnswerCache();
		const { pipeline } = streamPipeline({
			generateStream: withAnswerCacheStream(probe.generateStream, {
				cache,
				ttlMs: 60_000,
				corpusVersion: 'v1'
			})
		});
		const controller = new AbortController();
		const iterator = pipeline.stream({ ...ask('question'), signal: controller.signal }, CTX);
		const first = iterator.next();
		await until(() => probe.inputs.length === 1);
		live.push(textDelta('half'));
		await first;

		controller.abort(new Error('client left'));
		const rest: ChatStreamEvent[] = [];
		for (;;) {
			const step = await iterator.next();
			if (step.done) break;
			rest.push(step.value);
		}
		live.push(textDelta(' rest'));
		live.push(doneEvent());
		await settleAll();

		expect(typesOf(rest)).toStrictEqual(['error']);
		expect(cache.size()).toBe(0);
		expect(live.returned).toBe(1);
	});
});

describe('stream wrapper leakage and exports', () => {
	it('given the cache and FAQ events, when questions and answers pass through, then no event, key or hit carries the question, the answer, the user or the session', async () => {
		const faqEvents: unknown[] = [];
		const cacheEvents: unknown[] = [];
		const keys: string[] = [];
		const probe = probeStream(() => textStream(['Top secret answer.']));
		const { pipeline } = streamPipeline({
			session: { secret: SECRET },
			generateStream: withFaqShortCircuitStream(
				withAnswerCacheStream(probe.generateStream, {
					cache: {
						get: () => undefined,
						set: (key) => {
							keys.push(key);
						}
					},
					ttlMs: 60_000,
					corpusVersion: 'v1',
					onEvent: (event) => void cacheEvents.push(event)
				}),
				FAQ,
				{ onEvent: (event) => void faqEvents.push(event) }
			)
		});

		const done = doneOf(
			await collect(pipeline.stream(ask('Where is my invoice number 9917?'), CTX))
		);
		await collect(pipeline.stream(ask('how do i reset my password'), CTX));

		const everything = JSON.stringify([faqEvents, cacheEvents, keys]);
		for (const secret of ['invoice', '9917', 'Top secret', 'user-1', done.sessionToken ?? 'none']) {
			expect(everything.includes(secret), secret).toBe(false);
		}
		expect(keys).toHaveLength(1);
	});

	it('given a stored answer for one user, when another user asks, then the default shares it as the generate wrapper does and a variant keeps them apart', async () => {
		const asBob = { userId: 'bob', clientId: '203.0.113.9' };
		for (const [variant, calls] of [
			[undefined, 1],
			[(input: GenerateInput) => input.ctx.userId ?? 'anon', 2]
		] as const) {
			const probe = probeStream(() => textStream(['answer']));
			const { pipeline } = streamPipeline({
				generateStream: withAnswerCacheStream(probe.generateStream, {
					cache: createMemoryAnswerCache(),
					ttlMs: 60_000,
					corpusVersion: 'v1',
					...(variant ? { variant } : {})
				})
			});

			await collect(pipeline.stream(ask('same question'), CTX));
			const second = await collect(pipeline.stream(ask('same question'), asBob));

			expect(probe.inputs).toHaveLength(calls);
			expect(doneOf(second).reply).toBe('answer');
		}
	});

	it('given a hit, when it is served, then the provider event it emits carries no usage, source, session or user data', async () => {
		const cache = createMemoryAnswerCache();
		const probe = probeStream(() => textStream(['answer'], [usageEvent(5, 5)]));
		const wrapped = withAnswerCacheStream(probe.generateStream, {
			cache,
			ttlMs: 60_000,
			corpusVersion: 'v1'
		});
		const first = wrapped({
			messages: [],
			userMessage: 'q one',
			history: [],
			documents: [],
			ctx: CTX
		});
		for await (const event of first) void event;

		const hit: ProviderStreamEvent[] = [];
		for await (const event of wrapped({
			messages: [],
			userMessage: 'q one',
			history: [],
			documents: [],
			ctx: CTX
		})) {
			hit.push(event);
		}

		expect(hit.map((event) => event.type)).toStrictEqual(['delta', 'done']);
		expect(JSON.stringify(hit)).not.toContain('user-1');
		expect(JSON.stringify(hit)).not.toContain('inputTokens');
	});

	it('given the server entry, when its exports are read, then both stream wrappers are the same functions as the modules', () => {
		const entry = server as Record<string, unknown>;

		expect(entry.withAnswerCacheStream).toBe(withAnswerCacheStream);
		expect(entry.withFaqShortCircuitStream).toBe(withFaqShortCircuitStream);
	});
});

async function keyFor(question: string): Promise<string> {
	const { buildAnswerCacheKey } = await import('../../../lib/retrieval/answer-cache.js');
	return buildAnswerCacheKey({ question, corpusVersion: 'v1' });
}
