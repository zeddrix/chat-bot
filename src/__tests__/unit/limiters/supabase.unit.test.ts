import type { SupabaseClient } from '@supabase/supabase-js';
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import {
	DEFAULT_LIMITER_TIMEOUT_MS,
	LimiterUnavailableError,
	MAX_CLEANUP_BATCH,
	MAX_LIMITER_TIMEOUT_MS,
	MIN_LIMITER_SECRET_CHARS,
	createSupabaseLimiter,
	hashLimiterKey,
	type LimiterErrorInfo,
	type LimiterFailureMode,
	type SupabaseLimiter,
	type RpcClient,
	type RpcResponse,
	type SupabaseLimiterOptions
} from '$lib/limiters/index.js';

const SECRET = 'unit-secret-0123456789';
const CTX = { userId: 'user-77@example.com', clientId: '203.0.113.9' };
const T0 = Date.UTC(2026, 11, 20, 12, 0, 0);
const CANARY = 'CANARY-upstream-detail-9f3a';

interface Call {
	fn: string;
	args: Record<string, unknown>;
}

function consumed(allowed: boolean, remaining: number, resetAt = T0 + 60_000): RpcResponse {
	return { data: { allowed, remaining, reset_at_ms: resetAt }, error: null };
}

function fakeClient(respond: (call: Call) => RpcResponse | Promise<RpcResponse>) {
	const calls: Call[] = [];
	const client: RpcClient = {
		rpc(fn, args) {
			const call = { fn, args };
			calls.push(call);
			return Promise.resolve(respond(call));
		}
	};
	return { client, calls };
}

function make(
	overrides: Partial<SupabaseLimiterOptions> = {},
	respond?: (call: Call) => RpcResponse
) {
	const fake = fakeClient(respond ?? (() => consumed(true, 2)));
	const errors: LimiterErrorInfo[] = [];
	const limiter: SupabaseLimiter = createSupabaseLimiter({
		name: 'chat-hour',
		limit: 3,
		windowMs: 60_000,
		client: fake.client,
		secret: SECRET,
		onError: (info) => errors.push(info),
		...overrides
	});
	return { limiter, errors, ...fake };
}

async function until(done: () => boolean): Promise<void> {
	for (let i = 0; i < 1_000 && !done(); i += 1) {
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
	if (!done()) throw new Error('condition never became true');
}

async function failure(work: Promise<unknown>): Promise<LimiterUnavailableError> {
	try {
		await work;
	} catch (error) {
		expect(error).toBeInstanceOf(LimiterUnavailableError);
		return error as LimiterUnavailableError;
	}
	throw new Error('expected a rejection');
}

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

let consoleSpies: Array<ReturnType<typeof vi.spyOn>> = [];

beforeEach(() => {
	consoleSpies = [vi.spyOn(console, 'error'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'log')];
});

afterEach(() => {
	const calls = consoleSpies.map((spy) => spy.mock.calls.length);
	vi.restoreAllMocks();
	expect(calls).toEqual([0, 0, 0]);
});

describe('createSupabaseLimiter calls', () => {
	it('given a consume, when it runs, then one consume_rate_limit rpc is sent with the hashed key, the limiter name, the window and the limit and nothing else', async () => {
		const { limiter, calls } = make();

		const result = await limiter.consume('user-77@example.com', CTX);

		expect(result).toEqual({ allowed: true, remaining: 2, resetAt: T0 + 60_000 });
		expect(calls).toHaveLength(1);
		expect(calls[0].fn).toBe('consume_rate_limit');
		expect(calls[0].args).toEqual({
			p_limiter: 'chat-hour',
			p_key_hash: await hashLimiterKey(SECRET, 'chat-hour', 'user-77@example.com'),
			p_window_ms: 60_000,
			p_max: 3
		});
		expect(JSON.stringify(calls)).not.toContain('user-77');
		expect(JSON.stringify(calls)).not.toContain('example.com');
	});

	it('given an injected clock, when consumed, then the time is sent as an ISO p_now and otherwise the database clock decides', async () => {
		const withClock = make({ now: () => T0 });
		const without = make();

		await withClock.limiter.consume('k', CTX);
		await without.limiter.consume('k', CTX);

		expect(withClock.calls[0].args.p_now).toBe(new Date(T0).toISOString());
		expect('p_now' in without.calls[0].args).toBe(false);
	});

	it('given a denial from the database, when consumed, then the denial and the reset time pass through', async () => {
		const { limiter } = make({}, () => consumed(false, 0, T0 + 5_000));

		expect(await limiter.consume('k', CTX)).toEqual({
			allowed: false,
			remaining: 0,
			resetAt: T0 + 5_000
		});
	});

	it('given an own key function, when consumed, then it decides the hashed key and the limiter name is part of the hash', async () => {
		const byIp = make({ key: (ctx) => `ip:${ctx.clientId}` });
		const other = make({ name: 'chat-day', key: (ctx) => `ip:${ctx.clientId}` });

		await byIp.limiter.consume('ignored-pipeline-key', CTX);
		await other.limiter.consume('ignored-pipeline-key', CTX);

		expect(byIp.calls[0].args.p_key_hash).toBe(
			await hashLimiterKey(SECRET, 'chat-hour', 'ip:203.0.113.9')
		);
		expect(other.calls[0].args.p_key_hash).toBe(
			await hashLimiterKey(SECRET, 'chat-day', 'ip:203.0.113.9')
		);
		expect(byIp.calls[0].args.p_key_hash).not.toBe(other.calls[0].args.p_key_hash);
		expect(JSON.stringify(byIp.calls)).not.toContain('203.0.113.9');
	});

	it('given calls whose answers arrive in reverse order, when awaited together, then each caller receives its own answer', async () => {
		const waiting = new Map<string, (response: RpcResponse) => void>();
		const client: RpcClient = {
			rpc: (_fn, args) =>
				new Promise<RpcResponse>((resolve) => waiting.set(String(args.p_key_hash), resolve))
		};
		const limiter = createSupabaseLimiter({
			name: 'chat-hour',
			limit: 3,
			windowMs: 60_000,
			client,
			secret: SECRET
		});
		const hashes = await Promise.all(
			['a', 'b', 'c'].map((key) => hashLimiterKey(SECRET, 'chat-hour', key))
		);

		const pending = [
			limiter.consume('a', CTX),
			limiter.consume('b', CTX),
			limiter.consume('c', CTX)
		];
		await until(() => waiting.size === 3);
		waiting.get(hashes[2])?.(consumed(true, 0));
		waiting.get(hashes[0])?.(consumed(true, 2));
		waiting.get(hashes[1])?.(consumed(false, 0));

		expect((await Promise.all(pending)).map((r) => [r.allowed, r.remaining])).toEqual([
			[true, 2],
			[false, 0],
			[true, 0]
		]);
	});

	it('given the same key twice or an rpc that fails, when consumed, then every consume makes exactly one rpc and none is retried or deduplicated', async () => {
		const ok = make();
		await ok.limiter.consume('k', CTX);
		await ok.limiter.consume('k', CTX);
		const broken = make({}, () => ({ data: null, error: { message: CANARY } }));
		await failure(broken.limiter.consume('k', CTX));

		expect(ok.calls).toHaveLength(2);
		expect(broken.calls).toHaveLength(1);
	});
});

describe('createSupabaseLimiter failure modes', () => {
	const MALFORMED: Array<[string, unknown]> = [
		['null data', null],
		['an array', [{ allowed: true, remaining: 1, reset_at_ms: T0 }]],
		['a string', 'allowed'],
		['an empty object', {}],
		['a non-boolean allowed', { allowed: 'yes', remaining: 1, reset_at_ms: T0 }],
		['a null remaining', { allowed: true, remaining: null, reset_at_ms: T0 }],
		['a negative remaining', { allowed: true, remaining: -1, reset_at_ms: T0 }],
		['a fractional remaining', { allowed: true, remaining: 1.5, reset_at_ms: T0 }],
		['a remaining above the limit', { allowed: true, remaining: 4, reset_at_ms: T0 }],
		['a string remaining', { allowed: true, remaining: '1', reset_at_ms: T0 }],
		['a missing reset', { allowed: true, remaining: 1 }],
		['a NaN reset', { allowed: true, remaining: 1, reset_at_ms: Number.NaN }],
		['a string reset', { allowed: true, remaining: 1, reset_at_ms: String(T0) }]
	];

	it('given the default closed mode, when the rpc reports an error, then consume rejects with rpc_error and nothing of the error escapes', async () => {
		const spies = [vi.spyOn(console, 'error'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'log')];
		const { limiter, errors } = make({}, () => ({
			data: null,
			error: { message: CANARY, details: CANARY, hint: CANARY, code: '42501' }
		}));

		const error = await failure(limiter.consume('user-77@example.com', CTX));

		expect(error.category).toBe('rpc_error');
		expect(error.message).toBe('rate limiter unavailable');
		expect(errors).toEqual([{ limiter: 'chat-hour', category: 'rpc_error' }]);
		const everything =
			JSON.stringify([error, Object.getOwnPropertyNames(error), errors]) + String(error.stack);
		expect(everything).not.toContain(CANARY);
		expect(everything).not.toContain('user-77');
		for (const spy of spies) expect(spy).not.toHaveBeenCalled();
	});

	it.each(MALFORMED)(
		'given %s from the database, when consumed in the closed mode, then it rejects with malformed',
		async (_label, data) => {
			const { limiter, errors } = make({}, () => ({ data, error: null }));

			const error = await failure(limiter.consume('k', CTX));

			expect(error.category).toBe('malformed');
			expect(errors).toEqual([{ limiter: 'chat-hour', category: 'malformed' }]);
		}
	);

	it('given an rpc that throws, rejects or throws synchronously, when consumed, then it rejects with exception and carries no cause', async () => {
		const makers: Array<RpcClient['rpc']> = [
			() => {
				throw new Error(CANARY);
			},
			() => Promise.reject(new Error(CANARY)),
			() => ({ then: (_ok: unknown, bad: (e: unknown) => void) => bad(new Error(CANARY)) }) as never
		];

		for (const rpc of makers) {
			const limiter = createSupabaseLimiter({
				name: 'chat-hour',
				limit: 3,
				windowMs: 60_000,
				client: { rpc },
				secret: SECRET
			});
			const error = await failure(limiter.consume('k', CTX));
			expect(error.category).toBe('exception');
			expect(error.cause).toBeUndefined();
			expect(JSON.stringify(error) + String(error.stack)).not.toContain(CANARY);
		}
	});

	it('given an injected clock that throws, when consumed, then it fails as an exception without calling the rpc', async () => {
		const { limiter, calls } = make({
			now: () => {
				throw new Error(CANARY);
			}
		});

		const error = await failure(limiter.consume('k', CTX));

		expect(error.category).toBe('exception');
		expect(calls).toEqual([]);
	});

	it('given failure open, when the rpc fails or answers badly, then the request is allowed with no remaining and the error is still reported', async () => {
		const variants: Array<RpcClient['rpc']> = [
			async () => ({ data: null, error: { message: CANARY } }),
			async () => ({ data: { allowed: 'x' }, error: null }),
			() => Promise.reject(new Error(CANARY)),
			() => {
				throw new Error(CANARY);
			}
		];
		const seen: LimiterErrorInfo[] = [];

		for (const rpc of variants) {
			const limiter = createSupabaseLimiter({
				name: 'chat-hour',
				limit: 3,
				windowMs: 60_000,
				client: { rpc },
				secret: SECRET,
				failure: 'open',
				onError: (info) => seen.push(info)
			});
			expect(await limiter.consume('k', CTX)).toEqual({ allowed: true });
		}

		expect(seen.map((info) => info.category)).toEqual([
			'rpc_error',
			'malformed',
			'exception',
			'exception'
		]);
		expect(JSON.stringify(seen)).not.toContain(CANARY);
	});

	it('given failure open and a key that cannot be derived, when consumed, then it still throws bad_key and never calls the rpc', async () => {
		const { limiter, calls, errors } = make({ failure: 'open', key: () => '' });

		const error = await failure(limiter.consume('k', CTX));

		expect(error.category).toBe('bad_key');
		expect(calls).toEqual([]);
		expect(errors).toEqual([{ limiter: 'chat-hour', category: 'bad_key' }]);
	});

	it('given a key over the length cap, when consumed, then it throws bad_key and sends nothing', async () => {
		const { limiter, calls } = make();

		const error = await failure(limiter.consume('k'.repeat(257), CTX));

		expect(error.category).toBe('bad_key');
		expect(calls).toEqual([]);
	});

	it('given an onError hook that throws, when the rpc fails, then the original failure is still raised', async () => {
		const { limiter } = make(
			{
				onError: () => {
					throw new Error(CANARY);
				}
			},
			() => ({ data: null, error: { message: CANARY } })
		);

		const error = await failure(limiter.consume('k', CTX));

		expect(error.category).toBe('rpc_error');
	});
});

describe('createSupabaseLimiter timeout', () => {
	it('given an rpc that never answers, when the timeout passes, then it fails with timeout and a late answer is ignored', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		let late: (response: RpcResponse) => void = () => undefined;
		let called = false;
		const reported: LimiterErrorInfo[] = [];
		const client: RpcClient = {
			rpc: () =>
				new Promise<RpcResponse>((resolve) => {
					called = true;
					late = resolve;
				})
		};
		const limiter = createSupabaseLimiter({
			name: 'chat-hour',
			limit: 3,
			windowMs: 60_000,
			client,
			secret: SECRET,
			timeoutMs: 2_000,
			onError: (info) => reported.push(info)
		});

		const pending = failure(limiter.consume('k', CTX));
		await until(() => called);
		await vi.advanceTimersByTimeAsync(1_999);
		await vi.advanceTimersByTimeAsync(1);
		const error = await pending;
		late(consumed(true, 2));
		await vi.advanceTimersByTimeAsync(10);

		expect(error.category).toBe('timeout');
		expect(reported).toEqual([{ limiter: 'chat-hour', category: 'timeout' }]);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('given an rpc that answers in time or fails, when it settles, then its timer is cleared', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		const ok = make();
		const bad = make({}, () => {
			throw new Error('boom');
		});

		await ok.limiter.consume('k', CTX);
		await failure(bad.limiter.consume('k', CTX));

		expect(vi.getTimerCount()).toBe(0);
	});

	it('given failure open and a timeout, when the rpc hangs, then the request is allowed', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		let called = false;
		const client: RpcClient = {
			rpc: () => {
				called = true;
				return new Promise<RpcResponse>(() => undefined);
			}
		};
		const limiter = createSupabaseLimiter({
			name: 'chat-hour',
			limit: 3,
			windowMs: 60_000,
			client,
			secret: SECRET,
			timeoutMs: 500,
			failure: 'open'
		});

		const pending = limiter.consume('k', CTX);
		await until(() => called);
		await vi.advanceTimersByTimeAsync(500);

		expect(await pending).toEqual({ allowed: true });
	});
});

describe('createSupabaseLimiter defaults and modes', () => {
	it('given no timeoutMs, when the rpc hangs, then the documented default decides', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		let called = false;
		const client: RpcClient = {
			rpc: () => {
				called = true;
				return new Promise<RpcResponse>(() => undefined);
			}
		};
		const limiter = createSupabaseLimiter({
			name: 'chat-hour',
			limit: 3,
			windowMs: 60_000,
			client,
			secret: SECRET
		});
		let settled = false;

		const pending = failure(limiter.consume('k', CTX)).then((error) => {
			settled = true;
			return error;
		});
		await until(() => called);
		await vi.advanceTimersByTimeAsync(DEFAULT_LIMITER_TIMEOUT_MS - 1);
		expect(settled).toBe(false);
		await vi.advanceTimersByTimeAsync(1);

		expect((await pending).category).toBe('timeout');
	});

	it('given each failure mode and a failing rpc, when consumed, then closed rejects and open allows', async () => {
		const modes: LimiterFailureMode[] = ['closed', 'open'];
		const outcomes: string[] = [];

		for (const failureMode of modes) {
			const { limiter } = make({ failure: failureMode }, () => ({
				data: null,
				error: { message: CANARY }
			}));
			try {
				outcomes.push(`${failureMode}:${(await limiter.consume('k', CTX)).allowed}`);
			} catch (error) {
				outcomes.push(`${failureMode}:${(error as LimiterUnavailableError).category}`);
			}
		}

		expect(outcomes).toEqual(['closed:rpc_error', 'open:true']);
	});
});

describe('createSupabaseLimiter cleanup', () => {
	it('given a cleanup call, when it runs, then cleanup_rate_limits is called with the batch and the deleted count is returned', async () => {
		const { limiter, calls } = make({}, () => ({ data: 7, error: null }));

		expect(await limiter.cleanup()).toBe(7);
		expect(await limiter.cleanup(50)).toBe(7);

		expect(calls.map((call) => [call.fn, call.args])).toEqual([
			['cleanup_rate_limits', { p_batch: 1000 }],
			['cleanup_rate_limits', { p_batch: 50 }]
		]);
	});

	it('given a failing or malformed cleanup, when it runs, then it rejects with a LimiterUnavailableError and no detail', async () => {
		const failing = make({}, () => ({ data: null, error: { message: CANARY } }));
		const malformed = make({}, () => ({ data: 'many', error: null }));
		const negative = make({}, () => ({ data: -1, error: null }));
		const throwing = make({}, () => {
			throw new Error(CANARY);
		});

		const errors = [
			await failure(failing.limiter.cleanup()),
			await failure(malformed.limiter.cleanup()),
			await failure(negative.limiter.cleanup()),
			await failure(throwing.limiter.cleanup())
		];

		expect(errors.map((error) => error.category)).toEqual([
			'rpc_error',
			'malformed',
			'malformed',
			'exception'
		]);
		expect(JSON.stringify(errors) + errors.map((e) => e.stack).join()).not.toContain(CANARY);
	});

	it('given an out of range batch, when cleanup runs, then a TypeError is thrown before any rpc', async () => {
		const { limiter, calls } = make();

		for (const batch of [0, -1, 1.5, MAX_CLEANUP_BATCH + 1, Number.NaN]) {
			await expect(limiter.cleanup(batch)).rejects.toBeInstanceOf(TypeError);
		}
		expect(calls).toEqual([]);
	});
});

describe('createSupabaseLimiter creation', () => {
	it('given invalid options, when created, then a TypeError is thrown', () => {
		const fake = fakeClient(() => consumed(true, 1));
		const base: SupabaseLimiterOptions = {
			name: 'chat-hour',
			limit: 3,
			windowMs: 60_000,
			client: fake.client,
			secret: SECRET
		};
		const bad: Array<Partial<SupabaseLimiterOptions>> = [
			{ secret: 'x'.repeat(MIN_LIMITER_SECRET_CHARS - 1) },
			{ secret: 5 as never },
			{ client: null as never },
			{ client: {} as never },
			{ failure: 'maybe' as never },
			{ timeoutMs: 0 },
			{ timeoutMs: MAX_LIMITER_TIMEOUT_MS + 1 },
			{ timeoutMs: 1.5 },
			{ onError: 'log' as never },
			{ name: 'Bad Name' },
			{ limit: 0 },
			{ windowMs: 0 }
		];

		for (const override of bad) {
			expect(
				() => createSupabaseLimiter({ ...base, ...override }),
				JSON.stringify(override)
			).toThrow(TypeError);
		}
		expect(() => createSupabaseLimiter(base)).not.toThrow();
		expect(() =>
			createSupabaseLimiter({
				...base,
				secret: 'x'.repeat(MIN_LIMITER_SECRET_CHARS),
				timeoutMs: MAX_LIMITER_TIMEOUT_MS
			})
		).not.toThrow();
	});

	it('given the name and phase, when created, then they are on the limiter and an absent phase stays absent', () => {
		const plain = make();
		const early = make({ phase: 'beforeHumanCheck' });

		expect(plain.limiter.name).toBe('chat-hour');
		expect('phase' in plain.limiter).toBe(false);
		expect(early.limiter.phase).toBe('beforeHumanCheck');
	});

	it('given a real Supabase client type, when passed as the client option, then it satisfies the rpc contract', () => {
		const assignable = (client: SupabaseClient): RpcClient => client;

		expectTypeOf<SupabaseClient>().toExtend<RpcClient>();
		expect(typeof assignable).toBe('function');
	});
});
