import { describe, expect, it } from 'vitest';
import type { GenerateInput, GenerateResult } from '../../../lib/core/types.js';
import type { ProviderStreamEvent } from '../../../lib/providers/types.js';
import { createMemoryAnswerCache, withAnswerCache } from '../../../lib/retrieval/answer-cache.js';
import { createFaqMatcher, withFaqShortCircuit } from '../../../lib/retrieval/faq.js';
import { withAnswerCacheStream } from '../../../lib/retrieval/stream-cache.js';
import { withFaqShortCircuitStream } from '../../../lib/retrieval/stream-faq.js';
import type { AnswerCache, AnswerCacheOptions } from '../../../lib/retrieval/types.js';
import { deferred, doneEvent, textDelta, usageEvent, until } from '../core/stream-harness.js';
import { QUESTION, drain, request, settle, textOfEvents } from './stream-cache-harness.js';

interface Reply {
	text: string;
	inputTokens?: number;
	outputTokens?: number;
	requests?: number;
	error?: Error;
}

interface Scenario {
	name: string;
	inputs: GenerateInput[];
	replies: Reply[];
	options?: () => Partial<AnswerCacheOptions>;
	getFails?: 'throw' | 'reject';
	setFails?: 'throw' | 'reject';
	abort?: Error;
}

const FOLLOW_UP = [{ role: 'user' as const, content: 'earlier question' }];
const SHARED_ERROR = new Error('provider down');
const LONG = `${'tell me about the billing portal and everything in it '.repeat(12)}?`;

const SCENARIOS: Scenario[] = [
	{ name: 'cold then warm', inputs: [request(), request()], replies: [{ text: 'Open billing.' }] },
	{
		name: 'a reworded warm hit',
		inputs: [request(), request({}, ' HOW do I cancel?!  ')],
		replies: [{ text: 'Open billing.' }]
	},
	{
		name: 'a follow up bypass',
		inputs: [request({ history: FOLLOW_UP })],
		replies: [{ text: 'Sure.' }]
	},
	{
		name: 'cached follow ups',
		inputs: [request({ history: FOLLOW_UP }), request({ history: FOLLOW_UP })],
		replies: [{ text: 'Sure.' }],
		options: () => ({ cacheFollowUps: true })
	},
	{
		name: 'a question of punctuation only',
		inputs: [request({}, '?!...')],
		replies: [{ text: 'Eh?' }]
	},
	{
		name: 'a question of an emoji only',
		inputs: [request({}, '\u{1F600}')],
		replies: [{ text: 'Hi.' }]
	},
	{
		name: 'a corpus version that throws',
		inputs: [request(), request()],
		replies: [{ text: 'One.' }, { text: 'Two.' }],
		options: () => ({
			corpusVersion: () => {
				throw new Error('no version');
			}
		})
	},
	{
		name: 'a corpus version that rejects',
		inputs: [request()],
		replies: [{ text: 'One.' }],
		options: () => ({ corpusVersion: () => Promise.reject(new Error('no version')) })
	},
	{
		name: 'a cache get that throws',
		inputs: [request()],
		replies: [{ text: 'A.' }],
		getFails: 'throw'
	},
	{
		name: 'a cache get that rejects',
		inputs: [request()],
		replies: [{ text: 'A.' }],
		getFails: 'reject'
	},
	{
		name: 'a cache set that throws',
		inputs: [request(), request()],
		replies: [{ text: 'A.' }, { text: 'B.' }],
		setFails: 'throw'
	},
	{
		name: 'a cache set that rejects',
		inputs: [request()],
		replies: [{ text: 'A.' }],
		setFails: 'reject'
	},
	{
		name: 'shouldCache that says no',
		inputs: [request(), request()],
		replies: [{ text: 'A.' }, { text: 'B.' }],
		options: () => ({ shouldCache: () => false })
	},
	{
		name: 'shouldCache that throws',
		inputs: [request()],
		replies: [{ text: 'A.' }],
		options: () => ({
			shouldCache: () => {
				throw new Error('policy');
			}
		})
	},
	{
		name: 'shouldCache that accepts an empty reply',
		inputs: [request(), request()],
		replies: [{ text: '' }],
		options: () => ({ shouldCache: () => true })
	},
	{
		name: 'a blank reply',
		inputs: [request(), request()],
		replies: [{ text: '  \n ' }, { text: 'B.' }]
	},
	{
		name: 'an empty reply',
		inputs: [request(), request()],
		replies: [{ text: '' }, { text: 'B.' }]
	},
	{
		name: 'a provider failure then success',
		inputs: [request(), request()],
		replies: [{ text: '', error: SHARED_ERROR }, { text: 'B.' }]
	},
	{
		name: 'usage and request counts reaching shouldCache',
		inputs: [request()],
		replies: [{ text: 'A.', inputTokens: 3, outputTokens: 9, requests: 2 }]
	},
	{
		name: 'a per user variant',
		inputs: [
			request({ ctx: { userId: 'a', clientId: '1' } }),
			request({ ctx: { userId: 'b', clientId: '1' } }),
			request({ ctx: { userId: 'a', clientId: '1' } })
		],
		replies: [{ text: 'For a.' }, { text: 'For b.' }],
		options: () => ({ variant: (input) => input.ctx.userId ?? 'anon' })
	},
	{
		name: 'namespace, config version and a question cap',
		inputs: [request({}, LONG), request({}, `${LONG} and more`)],
		replies: [{ text: 'Long.' }],
		options: () => ({ namespace: 'docs', configVersion: 'c9', maxQuestionChars: 40 })
	},
	{
		name: 'a corpus version that changes between questions',
		inputs: [request(), request(), request()],
		replies: [{ text: 'v1 answer.' }, { text: 'v2 answer.' }],
		options: () => {
			let calls = 0;
			return { corpusVersion: () => (calls++ < 2 ? 'v1' : 'v2') };
		}
	},
	{
		name: 'a signal that is already aborted',
		inputs: [request()],
		replies: [{ text: 'never' }],
		abort: new Error('gone')
	}
];

interface Observed {
	outcomes: Array<{ ok: true; text: string } | { ok: false; error: unknown }>;
	ops: unknown[];
	events: string[];
	providerInputs: string[];
	judged: unknown[];
}

function recordingCache(scenario: Scenario): { cache: AnswerCache; ops: unknown[] } {
	const memory = createMemoryAnswerCache();
	const ops: unknown[] = [];
	const cache: AnswerCache = {
		get(key) {
			ops.push(['get', key]);
			if (scenario.getFails === 'throw') throw new Error('get broke');
			if (scenario.getFails === 'reject') return Promise.reject(new Error('get broke'));
			return memory.get(key);
		},
		set(key, value, ttl) {
			ops.push(['set', key, value, ttl]);
			if (scenario.setFails === 'throw') throw new Error('set broke');
			if (scenario.setFails === 'reject') return Promise.reject(new Error('set broke'));
			memory.set(key, value, ttl);
		}
	};
	return { cache, ops };
}

function optionsFor(scenario: Scenario, cache: AnswerCache, judged: unknown[], events: string[]) {
	const extra = scenario.options?.() ?? {};
	const own = extra.shouldCache;
	const base: AnswerCacheOptions = {
		cache,
		ttlMs: 60_000,
		corpusVersion: 'v1',
		onEvent: (event) => {
			events.push(event.op ? `${event.kind}:${event.op}` : event.kind);
		},
		...extra,
		shouldCache: (input, result) => {
			judged.push([input.userMessage, result]);
			if (own) return own(input, result);
			return typeof result.text === 'string' && result.text.trim().length > 0;
		}
	};
	return base;
}

function withSignal(scenario: Scenario, input: GenerateInput): GenerateInput {
	if (!scenario.abort) return input;
	const controller = new AbortController();
	controller.abort(scenario.abort);
	return { ...input, signal: controller.signal };
}

async function observeGenerate(scenario: Scenario): Promise<Observed> {
	const { cache, ops } = recordingCache(scenario);
	const events: string[] = [];
	const judged: unknown[] = [];
	const providerInputs: string[] = [];
	let call = 0;
	const generate = async (input: GenerateInput): Promise<GenerateResult> => {
		providerInputs.push(input.userMessage);
		const reply = scenario.replies[Math.min(call, scenario.replies.length - 1)];
		call += 1;
		if (reply.error) throw reply.error;
		return {
			text: reply.text,
			...(reply.inputTokens !== undefined ? { inputTokens: reply.inputTokens } : {}),
			...(reply.outputTokens !== undefined ? { outputTokens: reply.outputTokens } : {}),
			...(reply.requests !== undefined ? { requests: reply.requests } : {})
		};
	};
	const wrapped = withAnswerCache(generate, optionsFor(scenario, cache, judged, events));
	const outcomes: Observed['outcomes'] = [];
	for (const input of scenario.inputs) {
		const outcome = await settle(wrapped(withSignal(scenario, input)));
		outcomes.push(outcome.ok ? { ok: true, text: outcome.value.text } : outcome);
	}
	return { outcomes, ops, events, providerInputs, judged };
}

function streamOf(reply: Reply): AsyncIterable<ProviderStreamEvent> {
	return (async function* () {
		if (reply.error) throw reply.error;
		const third = Math.ceil(reply.text.length / 3);
		for (let at = 0; at < reply.text.length; at += third || 1) {
			yield textDelta(reply.text.slice(at, at + third));
		}
		if (reply.inputTokens !== undefined) yield usageEvent(reply.inputTokens, undefined);
		if (reply.outputTokens !== undefined) yield usageEvent(undefined, reply.outputTokens);
		yield {
			type: 'done',
			provider: 'fake',
			model: 'fake-1',
			...(reply.requests !== undefined ? { requests: reply.requests } : {})
		};
	})();
}

async function observeStream(scenario: Scenario): Promise<Observed> {
	const { cache, ops } = recordingCache(scenario);
	const events: string[] = [];
	const judged: unknown[] = [];
	const providerInputs: string[] = [];
	let call = 0;
	const generateStream = (input: GenerateInput) => {
		providerInputs.push(input.userMessage);
		const reply = scenario.replies[Math.min(call, scenario.replies.length - 1)];
		call += 1;
		return streamOf(reply);
	};
	const wrapped = withAnswerCacheStream(
		generateStream,
		optionsFor(scenario, cache, judged, events)
	);
	const outcomes: Observed['outcomes'] = [];
	for (const input of scenario.inputs) {
		const outcome = await settle(drain(wrapped(withSignal(scenario, input))));
		outcomes.push(outcome.ok ? { ok: true, text: textOfEvents(outcome.value) } : outcome);
	}
	return { outcomes, ops, events, providerInputs, judged };
}

describe('withAnswerCacheStream parity with withAnswerCache', () => {
	it.each(SCENARIOS.map((scenario) => [scenario.name, scenario] as const))(
		'given %s, when the same inputs run through both wrappers, then outcomes, cache operations, events, provider inputs and judged results are identical',
		async (_name, scenario) => {
			const expected = await observeGenerate(scenario);
			const actual = await observeStream(scenario);

			expect(actual.outcomes).toStrictEqual(expected.outcomes);
			expect(actual.ops).toStrictEqual(expected.ops);
			expect(actual.events).toStrictEqual(expected.events);
			expect(actual.providerInputs).toStrictEqual(expected.providerInputs);
			expect(actual.judged).toStrictEqual(expected.judged);
		}
	);

	it('given two identical questions at once, when both wrappers coalesce them, then the events, the provider call count and the stored entries match', async () => {
		const run = async (mode: 'generate' | 'stream') => {
			const gate = deferred<void>();
			const cache = createMemoryAnswerCache();
			const events: string[] = [];
			const options: AnswerCacheOptions = {
				cache,
				ttlMs: 60_000,
				corpusVersion: 'v1',
				onEvent: (event) => {
					events.push(event.kind);
				}
			};
			let calls = 0;
			const generate = async (): Promise<GenerateResult> => {
				calls += 1;
				await gate.promise;
				return { text: 'shared' };
			};
			const generateStream = () => {
				calls += 1;
				return (async function* () {
					await gate.promise;
					yield textDelta('shared');
					yield doneEvent();
				})();
			};
			const wrappedGenerate = withAnswerCache(generate, options);
			const wrappedStream = withAnswerCacheStream(generateStream, options);
			const read = (): Promise<string> =>
				mode === 'generate'
					? wrappedGenerate(request()).then((result) => result.text)
					: drain(wrappedStream(request())).then(textOfEvents);
			const first = read();
			const second = read();
			await until(() => events.includes('coalesced'));
			gate.resolve();
			const texts = await Promise.all([first, second]);
			return { texts, events: [...events].sort(), calls, size: cache.size() };
		};

		const expected = await run('generate');
		const actual = await run('stream');

		expect(actual).toStrictEqual(expected);
		expect(actual.calls).toBe(1);
		expect(actual.events).toStrictEqual(['coalesced', 'miss', 'stored']);
	});

	it('given a signal that aborts while the corpus version is pending, when it arrives, then both wrappers reject with the reason and never call the provider', async () => {
		const run = async (mode: 'generate' | 'stream') => {
			const gate = deferred<string>();
			const controller = new AbortController();
			const reason = new Error('left during key');
			let calls = 0;
			const options: AnswerCacheOptions = {
				cache: createMemoryAnswerCache(),
				ttlMs: 60_000,
				corpusVersion: () => gate.promise
			};
			const input = request({ signal: controller.signal });
			const pending =
				mode === 'generate'
					? settle(
							withAnswerCache(async () => {
								calls += 1;
								return { text: 'x' };
							}, options)(input)
						)
					: settle(
							withAnswerCacheStream(() => {
								calls += 1;
								return streamOf({ text: 'x' });
							}, options)(input).next()
						);
			await until(() => true);
			controller.abort(reason);
			gate.resolve('v1');
			const outcome = await pending;
			return { ok: outcome.ok, error: outcome.ok ? undefined : outcome.error, calls };
		};

		expect(await run('stream')).toStrictEqual(await run('generate'));
		expect((await run('stream')).error).toBeInstanceOf(Error);
	});

	it('given the key inputs, when the same answer is stored by both wrappers, then the stored keys and values are identical for every option combination', async () => {
		const combos: Array<Partial<AnswerCacheOptions>> = [
			{},
			{ configVersion: 'c1' },
			{ namespace: 'ns' },
			{ variant: () => 'v' },
			{ maxQuestionChars: 12 },
			{ configVersion: 'c1', namespace: 'ns', variant: () => 'v', maxQuestionChars: 12 }
		];
		for (const options of combos) {
			const scenario: Scenario = {
				name: 'keys',
				inputs: [request()],
				replies: [{ text: 'A.' }],
				options: () => options
			};
			const expected = await observeGenerate(scenario);
			const actual = await observeStream(scenario);
			expect(actual.ops).toStrictEqual(expected.ops);
			expect(expected.ops.length).toBeGreaterThan(1);
		}
	});
});

describe('withFaqShortCircuitStream parity with withFaqShortCircuit', () => {
	const entries = [
		{
			id: 'cancel',
			question: 'How do I cancel my subscription?',
			answer: 'Open Billing and press Cancel.'
		},
		{
			id: 'hours',
			question: 'What are your opening hours?',
			answer: 'Nine to five.',
			aliases: ['when are you open']
		}
	];
	const questions = [
		'How do I cancel my subscription?',
		'how do i cancel my subscription please',
		'When are you open?',
		'Do you sell guitars?',
		'cancel',
		'?!'
	];

	it.each(questions.map((question) => [question] as const))(
		'given the question %j, when both wrappers answer it, then the text, the event and the provider calls are identical',
		async (question) => {
			const observe = async (mode: 'generate' | 'stream') => {
				const matcher = createFaqMatcher(entries, { threshold: 0.7 });
				const events: unknown[] = [];
				const inputs: string[] = [];
				const onEvent = (event: unknown) => {
					events.push(event);
				};
				if (mode === 'generate') {
					const wrapped = withFaqShortCircuit(
						async (input) => {
							inputs.push(input.userMessage);
							return { text: 'model answer' };
						},
						matcher,
						{ onEvent }
					);
					return { text: (await wrapped(request({}, question))).text, events, inputs };
				}
				const wrapped = withFaqShortCircuitStream(
					(input) => {
						inputs.push(input.userMessage);
						return streamOf({ text: 'model answer' });
					},
					matcher,
					{ onEvent }
				);
				return { text: textOfEvents(await drain(wrapped(request({}, question)))), events, inputs };
			};

			expect(await observe('stream')).toStrictEqual(await observe('generate'));
		}
	);

	it('given a matcher that throws and an onEvent that throws, when both wrappers answer, then both fall back to the model and report the same events', async () => {
		const observe = async (mode: 'generate' | 'stream') => {
			const events: unknown[] = [];
			const matcher = () => {
				throw new Error('matcher broke');
			};
			const onEvent = (event: unknown) => {
				events.push(event);
				throw new Error('sink broke');
			};
			if (mode === 'generate') {
				const wrapped = withFaqShortCircuit(async () => ({ text: 'model' }), matcher, { onEvent });
				return { text: (await wrapped(request())).text, events };
			}
			const wrapped = withFaqShortCircuitStream(() => streamOf({ text: 'model' }), matcher, {
				onEvent
			});
			return { text: textOfEvents(await drain(wrapped(request()))), events };
		};

		expect(await observe('stream')).toStrictEqual(await observe('generate'));
	});

	it('given FAQ in front of the cache, when the same three questions run through both stacks, then the answers, FAQ events, cache events and provider calls are identical', async () => {
		const observe = async (mode: 'generate' | 'stream') => {
			const matcher = createFaqMatcher(entries);
			const faqEvents: string[] = [];
			const cacheEvents: string[] = [];
			let providerCalls = 0;
			const cache = createMemoryAnswerCache();
			const options: AnswerCacheOptions = {
				cache,
				ttlMs: 60_000,
				corpusVersion: 'v1',
				onEvent: (event) => {
					cacheEvents.push(event.kind);
				}
			};
			const faq = { onEvent: (event: { kind: string }) => void faqEvents.push(event.kind) };
			const texts: string[] = [];
			const asked = [QUESTION, 'When are you open?', QUESTION, 'Do you sell guitars?'];
			if (mode === 'generate') {
				const wrapped = withFaqShortCircuit(
					withAnswerCache(async () => {
						providerCalls += 1;
						return { text: 'model answer' };
					}, options),
					matcher,
					faq
				);
				for (const question of asked) texts.push((await wrapped(request({}, question))).text);
			} else {
				const wrapped = withFaqShortCircuitStream(
					withAnswerCacheStream(() => {
						providerCalls += 1;
						return streamOf({ text: 'model answer' });
					}, options),
					matcher,
					faq
				);
				for (const question of asked)
					texts.push(textOfEvents(await drain(wrapped(request({}, question)))));
			}
			return { texts, faqEvents, cacheEvents, providerCalls, size: cache.size() };
		};

		const expected = await observe('generate');
		expect(await observe('stream')).toStrictEqual(expected);
	});
});
