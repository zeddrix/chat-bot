import { getEventListeners } from 'node:events';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { createChatPipeline } from '../../../lib/core/pipeline.js';
import type {
	ChatBudget,
	ChatContext,
	ChatEvent,
	ChatPipelineConfig,
	ChatPipelineFailure,
	ChatPipelineRequest,
	ChatPipelineResult,
	ChatPipelineStage,
	GenerateInput
} from '../../../lib/core/types.js';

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

const NOW = Date.UTC(2026, 11, 19, 15, 0, 0);
const SECRET = 'abort-pipeline-secret-0123456789';
const CTX: ChatContext = { userId: 'user-1', clientId: '203.0.113.9' };
const BODY = { message: 'hello there' };

function setup(overrides: Partial<ChatPipelineConfig> = {}) {
	const events: ChatEvent[] = [];
	const generate = vi.fn(async (input: GenerateInput) => ({
		text: `reply to ${input.userMessage}`
	}));
	const pipeline = createChatPipeline({
		generate,
		now: () => NOW,
		onEvent: (event) => {
			events.push(event);
		},
		...overrides
	});
	return { pipeline, generate, events };
}

function failed(result: ChatPipelineResult): ChatPipelineFailure {
	if (result.ok) throw new Error('expected a failure');
	return result;
}

function listeners(signal: AbortSignal): number {
	return getEventListeners(signal, 'abort').length;
}

function budget(
	hooks: {
		isExhausted?: ChatBudget['isExhausted'];
		consume?: ChatBudget['consume'];
	} = {}
) {
	const consume = vi.fn(hooks.consume ?? (() => ({ usedBefore: 0, usedAfter: 1, limit: 100 })));
	const isExhausted = vi.fn(hooks.isExhausted ?? (() => false));
	const value: ChatBudget = { isExhausted, consume };
	return { value, consume, isExhausted };
}

function settled(promise: Promise<unknown>): Promise<string> {
	return promise.then(
		() => 'settled',
		() => 'settled'
	);
}

function started() {
	let signalStarted: () => void = () => undefined;
	const reached = new Promise<void>((resolve) => {
		signalStarted = resolve;
	});
	return { reached, signalStarted };
}

describe('pipeline abort signal wiring', () => {
	it('given a request without a signal, when it runs, then the retrieve and generate hooks get no signal key and the result is the usual success', async () => {
		const retrieve = vi.fn<NonNullable<ChatPipelineConfig['retrieve']>>(() => []);
		const { pipeline, generate } = setup({ retrieve });

		const result = await pipeline.handle({ body: BODY }, CTX);

		expect(result).toStrictEqual({
			ok: true,
			reply: 'reply to hello there',
			userMessage: 'hello there',
			documents: []
		});
		expect(Object.keys(retrieve.mock.calls[0][0]).sort()).toStrictEqual([
			'ctx',
			'history',
			'query'
		]);
		expect(Object.keys(generate.mock.calls[0][0]).sort()).toStrictEqual([
			'ctx',
			'documents',
			'history',
			'messages',
			'userMessage'
		]);
	});

	it('given a live signal, when the request runs, then retrieve and generate receive that very signal and it is still unaborted afterwards', async () => {
		const retrieve = vi.fn<NonNullable<ChatPipelineConfig['retrieve']>>(() => []);
		const { pipeline, generate } = setup({ retrieve });
		const controller = new AbortController();

		const result = await pipeline.handle({ body: BODY, signal: controller.signal }, CTX);

		expect(result.ok).toBe(true);
		expect(retrieve.mock.calls[0][0].signal).toBe(controller.signal);
		expect(generate.mock.calls[0][0].signal).toBe(controller.signal);
		expect(controller.signal.aborted).toBe(false);
		expect(listeners(controller.signal)).toBe(0);
	});

	it('given a signal that is not an AbortSignal, when the request runs, then it is treated as absent', async () => {
		const { pipeline, generate } = setup();

		for (const bogus of ['abort', 42, {}, { aborted: true }, null, [], () => undefined]) {
			const request = { body: BODY, signal: bogus } as unknown as ChatPipelineRequest;
			const result = await pipeline.handle(request, CTX);

			expect(result.ok).toBe(true);
		}
		for (const call of generate.mock.calls) expect('signal' in call[0]).toBe(false);
	});

	it('given an already aborted signal, when the request starts, then it fails CHAT_UNAVAILABLE at parse with the abort reason and no hook runs', async () => {
		const checkAccess = vi.fn(() => ({ allow: true as const }));
		const consume = vi.fn(() => ({ allowed: true }));
		const retrieve = vi.fn<NonNullable<ChatPipelineConfig['retrieve']>>(() => []);
		const { pipeline, generate, events } = setup({
			checkAccess,
			limiters: [{ name: 'm', consume }],
			retrieve,
			budget: budget().value
		});
		const reason = new Error('client left');
		const controller = new AbortController();
		controller.abort(reason);

		const result = failed(await pipeline.handle({ body: BODY, signal: controller.signal }, CTX));

		expect(result.code).toBe('CHAT_UNAVAILABLE');
		expect(result.stage).toBe('parse');
		expect(result.cause).toBe(reason);
		for (const hook of [checkAccess, consume, retrieve, generate])
			expect(hook).not.toHaveBeenCalled();
		expect(events.map((event) => [event.kind, event.code, event.stage])).toStrictEqual([
			['unavailable', 'CHAT_UNAVAILABLE', 'parse']
		]);
		expect(Object.keys(events[0]).includes('content')).toBe(false);
		expect(JSON.stringify(events[0])).not.toContain('client left');
	});

	it('given an aborted signal with the default reason and an invalid body, when the request starts, then the abort wins and the cause is an AbortError', async () => {
		const { pipeline } = setup();
		const controller = new AbortController();
		controller.abort();

		const result = failed(
			await pipeline.handle({ body: 'not an object', signal: controller.signal }, CTX)
		);

		expect(result.code).toBe('CHAT_UNAVAILABLE');
		expect(result.cause).toMatchObject({ name: 'AbortError' });
	});

	it('given an abort without a reason in a runtime that leaves it empty, when the request is interrupted, then the cause is still an AbortError', async () => {
		const { pipeline } = setup();
		const fake = {
			aborted: true,
			reason: undefined,
			addEventListener: () => undefined,
			removeEventListener: () => undefined
		} as unknown as AbortSignal;

		const result = failed(await pipeline.handle({ body: BODY, signal: fake }, CTX));

		expect(result.cause).toMatchObject({ name: 'AbortError' });
	});
});

describe('pipeline abort at every stage', () => {
	interface Case {
		stage: ChatPipelineStage;
		config(abort: () => void): Partial<ChatPipelineConfig>;
		body?: Record<string, unknown>;
		generated: boolean;
	}
	const cases: Case[] = [
		{
			stage: 'access',
			config: (abort) => ({
				checkAccess: () => {
					abort();
					return { allow: true };
				}
			}),
			generated: false
		},
		{
			stage: 'limit',
			config: (abort) => ({
				limiters: [
					{
						name: 'm',
						consume: () => {
							abort();
							return { allowed: true };
						}
					}
				]
			}),
			generated: false
		},
		{
			stage: 'human',
			config: (abort) => ({
				session: { secret: SECRET },
				verifyHuman: () => {
					abort();
					return true;
				}
			}),
			body: { humanProof: 'proof' },
			generated: false
		},
		{
			stage: 'budget',
			config: (abort) => ({
				budget: budget({
					isExhausted: () => {
						abort();
						return false;
					}
				}).value
			}),
			generated: false
		},
		{
			stage: 'moderation',
			config: (abort) => ({
				moderate: () => {
					abort();
					return { flagged: false };
				}
			}),
			generated: false
		},
		{
			stage: 'retrieve',
			config: (abort) => ({
				retrieve: () => {
					abort();
					return [];
				}
			}),
			generated: false
		},
		{
			stage: 'generate',
			config: (abort) => ({
				generate: () => {
					abort();
					return { text: 'late reply' };
				}
			}),
			generated: true
		},
		{
			stage: 'output',
			config: (abort) => ({
				filterOutput: ({ text }) => {
					abort();
					return text;
				}
			}),
			generated: true
		}
	];

	it.each(cases)(
		'given a signal aborted inside the $stage hook, when the hook returns, then the request fails CHAT_UNAVAILABLE at $stage with the reason and later hooks never run',
		async ({ stage, config, body, generated }) => {
			const controller = new AbortController();
			const reason = new Error(`left during ${stage}`);
			const spent = budget();
			const sources = vi.fn(() => []);
			const { pipeline, generate, events } = setup({
				budget: spent.value,
				resolveSources: sources,
				...config(() => controller.abort(reason))
			});

			const result = failed(
				await pipeline.handle({ body: { ...BODY, ...body }, signal: controller.signal }, CTX)
			);

			expect(result.code).toBe('CHAT_UNAVAILABLE');
			expect(result.stage).toBe(stage);
			expect(result.cause).toBe(reason);
			if (!generated) expect(generate).not.toHaveBeenCalled();
			expect(spent.consume).not.toHaveBeenCalled();
			expect(sources).not.toHaveBeenCalled();
			expect(events.map((event) => event.kind)).toStrictEqual(['unavailable']);
			expect(events[0].stage).toBe(stage);
			expect(events[0].timings[stage]).toBeTypeOf('number');
			expect(listeners(controller.signal)).toBe(0);
		}
	);

	it('given a signal aborted inside resolveSources, when it returns, then the request fails at output and the budget is not charged', async () => {
		const controller = new AbortController();
		const spent = budget();
		const { pipeline } = setup({
			budget: spent.value,
			session: { secret: SECRET },
			resolveSources: () => {
				controller.abort();
				return [];
			}
		});

		const result = failed(await pipeline.handle({ body: BODY, signal: controller.signal }, CTX));

		expect(result.stage).toBe('output');
		expect(spent.consume).not.toHaveBeenCalled();
	});

	it('given a signal aborted inside budget.consume, when it returns, then the request fails at finalize, the one charge stands, nothing is signed and no completed event is sent', async () => {
		const controller = new AbortController();
		const spent = budget({
			consume: () => {
				controller.abort();
				return { usedBefore: 0, usedAfter: 1, limit: 100 };
			}
		});
		const { pipeline, events } = setup({ budget: spent.value, session: { secret: SECRET } });

		const result = failed(await pipeline.handle({ body: BODY, signal: controller.signal }, CTX));

		expect(result.stage).toBe('finalize');
		expect(result.code).toBe('CHAT_UNAVAILABLE');
		expect('turns' in result).toBe(false);
		expect(spent.consume).toHaveBeenCalledTimes(1);
		expect(events.map((event) => event.kind)).toStrictEqual(['unavailable']);
		expect(listeners(controller.signal)).toBe(0);
	});

	it('given an abort while budget.consume is still pending, when the charge finishes, then the request waited for it and then fails at finalize with nothing signed', async () => {
		const controller = new AbortController();
		let finish: () => void = () => undefined;
		const gate = started();
		const spent = budget({
			consume: () =>
				new Promise((resolve) => {
					finish = () => resolve({ usedBefore: 0, usedAfter: 1, limit: 100 });
					gate.signalStarted();
				})
		});
		const { pipeline } = setup({ budget: spent.value, session: { secret: SECRET } });

		const pending = pipeline.handle({ body: BODY, signal: controller.signal }, CTX);
		const outcome = settled(pending);
		await gate.reached;
		controller.abort();
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(await Promise.race([outcome, Promise.resolve('waiting')])).toBe('waiting');
		finish();
		const result = failed(await within(pending, 'pending'));

		expect(result.stage).toBe('finalize');
		expect('turns' in result).toBe(false);
	});

	it('given a budget.consume that aborts the signal and then throws, when the request fails, then the cause is the abort reason at finalize', async () => {
		const controller = new AbortController();
		const reason = new Error('left during the charge');
		const spent = budget({
			consume: () => {
				controller.abort(reason);
				throw new Error('store down');
			}
		});
		const { pipeline } = setup({ budget: spent.value });

		const result = failed(await pipeline.handle({ body: BODY, signal: controller.signal }, CTX));

		expect(result.stage).toBe('finalize');
		expect(result.cause).toBe(reason);
	});

	it('given a generate that fails for its own reason on a live signal, when the request fails, then the cause is that error and no listener is left', async () => {
		const boom = new Error('provider down');
		const controller = new AbortController();
		const { pipeline } = setup({
			generate: () => {
				throw boom;
			}
		});

		const result = failed(await pipeline.handle({ body: BODY, signal: controller.signal }, CTX));

		expect(result.stage).toBe('generate');
		expect(result.cause).toBe(boom);
		expect(listeners(controller.signal)).toBe(0);
	});

	it('given an abort after the human check issued a session, when a later limiter is interrupted, then the failure still carries the session token', async () => {
		const controller = new AbortController();
		const { pipeline } = setup({
			session: { secret: SECRET },
			verifyHuman: () => true,
			limiters: [
				{
					name: 'late',
					phase: 'afterHumanCheck',
					consume: () => {
						controller.abort();
						return { allowed: true };
					}
				}
			]
		});

		const result = failed(
			await pipeline.handle({ body: { ...BODY, humanProof: 'p' }, signal: controller.signal }, CTX)
		);

		expect(result.stage).toBe('limit');
		expect(result.sessionToken).toBeTypeOf('string');
	});
});

describe('pipeline abort and hooks that ignore the signal', () => {
	it('given a generate that never settles, when the signal aborts, then the request resolves at once and the late rejection raises no unhandled rejection', async () => {
		const unhandled = vi.fn();
		process.on('unhandledRejection', unhandled);
		try {
			let rejectLate: (error: Error) => void = () => undefined;
			const controller = new AbortController();
			const gate = started();
			const { pipeline } = setup({
				generate: () =>
					new Promise((_, reject) => {
						rejectLate = reject;
						gate.signalStarted();
					})
			});

			const pending = pipeline.handle({ body: BODY, signal: controller.signal }, CTX);
			await gate.reached;
			controller.abort();
			const result = failed(await within(pending, 'pending'));
			rejectLate(new Error('late failure'));
			await new Promise((resolve) => setTimeout(resolve, 10));

			expect(result.stage).toBe('generate');
			expect(result.code).toBe('CHAT_UNAVAILABLE');
			expect(unhandled).not.toHaveBeenCalled();
			expect(listeners(controller.signal)).toBe(0);
		} finally {
			process.off('unhandledRejection', unhandled);
		}
	});

	it('given a generate that settles successfully after the abort, when the request is already failed, then the late reply is dropped and nothing else runs', async () => {
		let resolveLate: (value: { text: string }) => void = () => undefined;
		const controller = new AbortController();
		const spent = budget();
		const gate = started();
		const { pipeline } = setup({
			budget: spent.value,
			generate: () =>
				new Promise((resolve) => {
					resolveLate = resolve;
					gate.signalStarted();
				})
		});

		const pending = pipeline.handle({ body: BODY, signal: controller.signal }, CTX);
		await gate.reached;
		controller.abort();
		const result = failed(await within(pending, 'pending'));
		resolveLate({ text: 'too late' });
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(result.stage).toBe('generate');
		expect(spent.consume).not.toHaveBeenCalled();
	});

	it('given a hook that throws because of the abort, when the signal is aborted, then the cause is the abort reason, and without an abort the thrown error is the cause as before', async () => {
		const controller = new AbortController();
		const reason = new Error('abort reason');
		const thrown = new Error('provider said aborted');
		const { pipeline } = setup({
			generate: () => {
				controller.abort(reason);
				throw thrown;
			}
		});
		const plain = setup({
			generate: () => {
				throw thrown;
			}
		});

		const aborted = failed(await pipeline.handle({ body: BODY, signal: controller.signal }, CTX));
		const normal = failed(
			await plain.pipeline.handle({ body: BODY, signal: new AbortController().signal }, CTX)
		);

		expect(aborted.cause).toBe(reason);
		expect(normal.cause).toBe(thrown);
		expect(normal.stage).toBe('generate');
	});
});

describe('pipeline abort between stages', () => {
	it('given a signal aborted by the event sink between two stages, when the next stage is due, then none of its hooks is started and nothing is charged', async () => {
		const controller = new AbortController();
		const spent = budget();
		const moderate = vi.fn(() => ({ flagged: false }));
		const retrieve = vi.fn(() => []);
		const generate = vi.fn(async () => ({ text: 'never' }));
		const events: ChatEvent[] = [];
		const { pipeline } = setup({
			budget: spent.value,
			moderate,
			retrieve,
			generate,
			detectInjection: () => ({ isInjection: false, isSuspicious: true, pattern: 'probe' }),
			onEvent: (event) => {
				events.push(event);
				if (event.kind === 'suspicious') controller.abort(new Error('left between stages'));
			}
		});

		const result = failed(await pipeline.handle({ body: BODY, signal: controller.signal }, CTX));

		expect(result.code).toBe('CHAT_UNAVAILABLE');
		expect(result.stage).toBe('moderation');
		expect(moderate).not.toHaveBeenCalled();
		expect(retrieve).not.toHaveBeenCalled();
		expect(generate).not.toHaveBeenCalled();
		expect(spent.consume).not.toHaveBeenCalled();
		expect(events.map((event) => event.kind)).toStrictEqual(['suspicious', 'unavailable']);
	});
});

describe('pipeline abort and every hook that ignores the signal', () => {
	interface Hung {
		stage: ChatPipelineStage;
		body?: Record<string, unknown>;
		config(hang: () => Promise<never>, spy: () => void): Partial<ChatPipelineConfig>;
	}
	const hung: Hung[] = [
		{
			stage: 'access',
			config: (hang, spy) => ({
				checkAccess: () => {
					spy();
					return hang();
				}
			})
		},
		{
			stage: 'limit',
			config: (hang, spy) => ({
				limiters: [
					{
						name: 'm',
						consume: () => {
							spy();
							return hang();
						}
					}
				]
			})
		},
		{
			stage: 'human',
			body: { humanProof: 'proof' },
			config: (hang, spy) => ({
				session: { secret: SECRET },
				verifyHuman: () => {
					spy();
					return hang();
				}
			})
		},
		{
			stage: 'budget',
			config: (hang, spy) => ({
				budget: budget({
					isExhausted: () => {
						spy();
						return hang();
					}
				}).value
			})
		},
		{
			stage: 'moderation',
			config: (hang, spy) => ({
				moderate: () => {
					spy();
					return hang();
				}
			})
		},
		{
			stage: 'retrieve',
			config: (hang, spy) => ({
				retrieve: () => {
					spy();
					return hang();
				}
			})
		},
		{
			stage: 'output',
			config: (hang, spy) => ({
				filterOutput: () => {
					spy();
					return hang();
				}
			})
		},
		{
			stage: 'output',
			config: (hang, spy) => ({
				resolveSources: () => {
					spy();
					return hang();
				}
			})
		}
	];
	const cases = hung.flatMap((entry) =>
		(['reject', 'resolve'] as const).map((mode) => ({ ...entry, mode }))
	);

	it.each(cases)(
		'given a never-settling hook at $stage that later $mode, when the signal aborts, then the request fails at $stage with the abort reason, no listener stays and nothing is unhandled',
		async ({ stage, body, config, mode }) => {
			const unhandled = vi.fn();
			process.on('unhandledRejection', unhandled);
			try {
				const controller = new AbortController();
				const reason = new Error(`left during ${stage}`);
				const gate = started();
				let settleLate: () => void = () => undefined;
				const hang = () =>
					new Promise<never>((resolve, reject) => {
						settleLate = () =>
							mode === 'reject' ? reject(new Error('late failure')) : resolve(undefined as never);
					});
				const { pipeline } = setup(config(hang, gate.signalStarted));

				const pending = pipeline.handle(
					{ body: { ...BODY, ...body }, signal: controller.signal },
					CTX
				);
				await gate.reached;
				controller.abort(reason);
				const result = failed(await within(pending, 'pending'));
				settleLate();
				await new Promise((resolve) => setTimeout(resolve, 10));

				expect(result.code).toBe('CHAT_UNAVAILABLE');
				expect(result.stage).toBe(stage);
				expect(result.cause).toBe(reason);
				expect(listeners(controller.signal)).toBe(0);
				expect(unhandled).not.toHaveBeenCalled();
			} finally {
				process.off('unhandledRejection', unhandled);
			}
		}
	);
});

describe('pipeline abort and the budget event', () => {
	it('given a charge that crosses 80 percent while the signal aborts, when it finishes, then the budget event is still sent and then one unavailable event', async () => {
		const controller = new AbortController();
		const spent = budget({
			consume: () => {
				controller.abort();
				return { usedBefore: 70, usedAfter: 85, limit: 100 };
			}
		});
		const { pipeline, events } = setup({ budget: spent.value });

		const result = failed(await pipeline.handle({ body: BODY, signal: controller.signal }, CTX));

		expect(result.stage).toBe('finalize');
		expect(events.map((event) => [event.kind, event.threshold])).toStrictEqual([
			['budget', 80],
			['unavailable', undefined]
		]);
	});

	it('given an event sink that aborts the signal on the budget event, when the request continues, then it fails at finalize without signing and the failure event carries no abort reason', async () => {
		const controller = new AbortController();
		const events: ChatEvent[] = [];
		const spent = budget({ consume: () => ({ usedBefore: 70, usedAfter: 85, limit: 100 }) });
		const { pipeline } = setup({
			budget: spent.value,
			session: { secret: SECRET },
			onEvent: (event) => {
				events.push(event);
				if (event.kind === 'budget') controller.abort(new Error('secret abort reason'));
			}
		});

		const result = failed(await pipeline.handle({ body: BODY, signal: controller.signal }, CTX));

		expect(result.stage).toBe('finalize');
		expect('turns' in result).toBe(false);
		expect(events.map((event) => event.kind)).toStrictEqual(['budget', 'unavailable']);
		expect(JSON.stringify(events)).not.toContain('secret abort reason');
		expect(events.every((event) => !('content' in event) && !('cause' in event))).toBe(true);
	});

	it('given a request that was aborted mid flight, when the same body is sent again with a fresh signal, then it succeeds and the budget was charged once in total', async () => {
		const controller = new AbortController();
		const gate = started();
		let calls = 0;
		const spent = budget();
		const { pipeline } = setup({
			budget: spent.value,
			generate: (input) => {
				calls += 1;
				if (calls === 1) {
					gate.signalStarted();
					return new Promise(() => undefined);
				}
				return { text: `reply to ${input.userMessage}` };
			}
		});

		const first = pipeline.handle({ body: BODY, signal: controller.signal }, CTX);
		await gate.reached;
		controller.abort();
		const aborted = failed(await within(first, 'first'));
		const retry = await pipeline.handle({ body: BODY, signal: new AbortController().signal }, CTX);

		expect(aborted.stage).toBe('generate');
		expect(retry.ok && retry.reply).toBe('reply to hello there');
		expect(spent.consume).toHaveBeenCalledTimes(1);
	});
});

describe('pipeline abort and listeners', () => {
	it('given one long-lived signal, when 50 requests succeed or fail on it, then no abort listener is left behind', async () => {
		const controller = new AbortController();
		const limited = setup({
			limiters: [{ name: 'm', consume: () => ({ allowed: false }) }]
		});
		const open = setup();

		for (let index = 0; index < 50; index += 1) {
			const target = index % 2 === 0 ? open : limited;
			await target.pipeline.handle({ body: BODY, signal: controller.signal }, CTX);
			expect(listeners(controller.signal)).toBe(0);
		}
	});

	it('given two concurrent requests, when only one signal aborts, then only that request fails', async () => {
		const first = new AbortController();
		const second = new AbortController();
		const release: Array<() => void> = [];
		const { pipeline } = setup({
			generate: (input) =>
				new Promise((resolve) => {
					release.push(() => resolve({ text: `reply ${input.userMessage}` }));
				})
		});

		const one = pipeline.handle({ body: { message: 'one' }, signal: first.signal }, CTX);
		const two = pipeline.handle({ body: { message: 'two' }, signal: second.signal }, CTX);
		await new Promise((resolve) => setTimeout(resolve, 5));
		first.abort();
		release.forEach((fire) => fire());

		expect(failed(await within(one, 'one')).code).toBe('CHAT_UNAVAILABLE');
		expect((await within(two, 'two')).ok).toBe(true);
	});

	it('given a signal aborted after the request succeeded, when the result is read, then it is unchanged and no listener remains', async () => {
		const controller = new AbortController();
		const { pipeline } = setup();

		const result = await pipeline.handle({ body: BODY, signal: controller.signal }, CTX);
		controller.abort();

		expect(result.ok).toBe(true);
		expect(listeners(controller.signal)).toBe(0);
	});

	it('given the same request with and without a live signal, when run, then the results and events are identical', async () => {
		const plain = setup({ session: { secret: SECRET } });
		const signalled = setup({ session: { secret: SECRET } });

		const a = await plain.pipeline.handle({ body: BODY }, CTX);
		const b = await signalled.pipeline.handle(
			{ body: BODY, signal: new AbortController().signal },
			CTX
		);

		expect(a.ok && b.ok).toBe(true);
		expect(a.ok && b.ok && Object.keys(a).sort()).toStrictEqual(Object.keys(b).sort());
		const strip = (events: ChatEvent[]) => events.map((event) => ({ ...event, sessionId: null }));
		expect(strip(plain.events)).toStrictEqual(strip(signalled.events));
	});
});

describe('pipeline abort and prototype-like inputs', () => {
	it('given messages named like Object prototype members, when run with a signal, then they answer normally', async () => {
		const { pipeline } = setup();
		const controller = new AbortController();

		for (const message of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
			const result = await pipeline.handle({ body: { message }, signal: controller.signal }, CTX);
			expect(result.ok && result.reply).toBe(`reply to ${message}`);
		}
		expectTypeOf<ChatPipelineRequest['signal']>().toEqualTypeOf<AbortSignal | undefined>();
		expectTypeOf<GenerateInput['signal']>().toEqualTypeOf<AbortSignal | undefined>();
		expect(listeners(controller.signal)).toBe(0);
	});
});
