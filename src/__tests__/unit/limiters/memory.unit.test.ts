import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	createMemoryLimiter,
	DEFAULT_MEMORY_LIMITER_MAX_KEYS,
	LimiterUnavailableError,
	type MemoryLimiter,
	type MemoryLimiterOnFull,
	type MemoryLimiterOptions
} from '$lib/limiters/index.js';
import type { LimiterResult } from '$lib/core/types.js';

const CTX = { userId: 'u1', clientId: '203.0.113.9' };
const T0 = Date.UTC(2026, 11, 20, 12, 0, 0);

function setup(overrides: Partial<MemoryLimiterOptions> = {}) {
	const clock = { now: T0 };
	const limiter: MemoryLimiter = createMemoryLimiter({
		name: 'chat-hour',
		limit: 3,
		windowMs: 60_000,
		now: () => clock.now,
		...overrides
	});
	const consume = (key = 'k') => limiter.consume(key, CTX) as LimiterResult;
	return { limiter, clock, consume };
}

afterEach(() => {
	vi.useRealTimers();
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

describe('createMemoryLimiter windows', () => {
	it('given a limit of 3, when one key consumes five times, then three pass with remaining 2, 1, 0 and the rest are denied with the same reset time', () => {
		const { consume } = setup();

		const out = Array.from({ length: 5 }, () => consume());

		expect(out).toEqual([
			{ allowed: true, remaining: 2, resetAt: T0 + 60_000 },
			{ allowed: true, remaining: 1, resetAt: T0 + 60_000 },
			{ allowed: true, remaining: 0, resetAt: T0 + 60_000 },
			{ allowed: false, remaining: 0, resetAt: T0 + 60_000 },
			{ allowed: false, remaining: 0, resetAt: T0 + 60_000 }
		]);
	});

	it('given a window boundary, when calls land one millisecond before and exactly at expiry, then the first is still counted and the second opens a fresh window', () => {
		const { consume, clock } = setup({ limit: 2, windowMs: 10_000 });

		const first = consume();
		clock.now = T0 + 9_999;
		const second = consume();
		const third = consume();
		clock.now = T0 + 10_000;
		const fourth = consume();
		const fifth = consume();
		const sixth = consume();

		expect([first, second, third].map((r) => [r.allowed, r.remaining])).toEqual([
			[true, 1],
			[true, 0],
			[false, 0]
		]);
		expect([fourth, fifth, sixth].map((r) => [r.allowed, r.remaining, r.resetAt])).toEqual([
			[true, 1, T0 + 20_000],
			[true, 0, T0 + 20_000],
			[false, 0, T0 + 20_000]
		]);
	});

	it('given the clock moves backwards, when calls arrive before the window start, then they still count in the same window and never reset it', () => {
		const { consume, clock } = setup({ limit: 2 });

		consume();
		clock.now = T0 - 3_600_000;
		const second = consume();
		clock.now = T0 - 7_200_000;
		const third = consume();

		expect([second, third].map((r) => [r.allowed, r.remaining])).toEqual([
			[true, 0],
			[false, 0]
		]);
	});

	it('given thousands of denied calls, when the window ends, then the counter never overflowed and the first call of the next window is allowed', () => {
		const { consume, clock } = setup({ limit: 2, windowMs: 1_000 });

		for (let i = 0; i < 5_000; i += 1) consume();
		clock.now = T0 + 1_000;

		expect(consume()).toEqual({ allowed: true, remaining: 1, resetAt: T0 + 2_000 });
	});

	it('given different keys, when each consumes, then every key has its own counter and window', () => {
		const { consume, clock } = setup({ limit: 1 });

		const a1 = consume('a');
		clock.now = T0 + 30_000;
		const b1 = consume('b');
		const a2 = consume('a');
		clock.now = T0 + 60_000;
		const a3 = consume('a');
		const b2 = consume('b');

		expect([a1.allowed, b1.allowed, a2.allowed, a3.allowed, b2.allowed]).toEqual([
			true,
			true,
			false,
			true,
			false
		]);
		expect([a1.resetAt, b1.resetAt, a3.resetAt, b2.resetAt]).toEqual([
			T0 + 60_000,
			T0 + 90_000,
			T0 + 120_000,
			T0 + 90_000
		]);
	});

	it('given consume calls issued together, when they are awaited as a batch, then exactly the limit passes and every remaining value is handed out once', async () => {
		const { limiter } = setup({ limit: 7 });

		const out = await Promise.all(
			Array.from({ length: 50 }, async () => limiter.consume('shared', CTX))
		);

		const allowed = out.filter((r) => r.allowed);
		expect(allowed).toHaveLength(7);
		expect(allowed.map((r) => r.remaining ?? -1).sort((a, b) => a - b)).toEqual([
			0, 1, 2, 3, 4, 5, 6
		]);
	});

	it('given a result object, when the caller mutates it, then later results are unaffected', () => {
		const { consume } = setup();

		const first = consume();
		first.remaining = 99;
		first.allowed = false;
		const second = consume();

		expect(second).toEqual({ allowed: true, remaining: 1, resetAt: T0 + 60_000 });
	});

	it('given no injected clock, when time is faked, then Date.now is the default source', () => {
		vi.useFakeTimers();
		vi.setSystemTime(T0);
		const limiter = createMemoryLimiter({ name: 'chat-hour', limit: 1, windowMs: 1_000 });

		const first = limiter.consume('k', CTX) as LimiterResult;
		vi.setSystemTime(T0 + 1_000);
		const second = limiter.consume('k', CTX) as LimiterResult;

		expect([first.allowed, first.resetAt]).toEqual([true, T0 + 1_000]);
		expect([second.allowed, second.resetAt]).toEqual([true, T0 + 2_000]);
	});
});

describe('createMemoryLimiter keys', () => {
	it('given an own key function, when consumed with different pipeline keys, then the own key decides the counter and receives the context', () => {
		const seen: unknown[] = [];
		const { limiter } = setup({
			limit: 1,
			key: (ctx) => {
				seen.push(ctx);
				return `ip:${ctx.clientId}`;
			}
		});

		const first = limiter.consume('user:a', CTX) as LimiterResult;
		const second = limiter.consume('user:b', CTX) as LimiterResult;
		const other = limiter.consume('user:a', {
			userId: 'u1',
			clientId: '198.51.100.7'
		}) as LimiterResult;

		expect([first.allowed, second.allowed, other.allowed]).toEqual([true, false, true]);
		expect(seen).toHaveLength(3);
		expect(limiter.size()).toBe(2);
	});

	it('given two limiters with different key functions on one context, when both consume, then each counts its own key', () => {
		const byUser = createMemoryLimiter({
			name: 'by-user',
			limit: 1,
			windowMs: 1_000,
			now: () => T0,
			key: (ctx) => `user:${ctx.userId}`
		});
		const byIp = createMemoryLimiter({
			name: 'by-ip',
			limit: 1,
			windowMs: 1_000,
			now: () => T0,
			key: (ctx) => `ip:${ctx.clientId}`
		});

		const a = byUser.consume('x', { userId: 'u1', clientId: 'ip1' }) as LimiterResult;
		const b = byIp.consume('x', { userId: 'u1', clientId: 'ip1' }) as LimiterResult;
		const c = byUser.consume('x', { userId: 'u2', clientId: 'ip1' }) as LimiterResult;
		const d = byIp.consume('x', { userId: 'u2', clientId: 'ip1' }) as LimiterResult;

		expect([a.allowed, b.allowed, c.allowed, d.allowed]).toEqual([true, true, true, false]);
	});

	it('given a key that is empty, too long, not a string or throws, when consumed, then it throws bad_key and creates no entry', () => {
		const bad = [
			() => '',
			() => 'k'.repeat(257),
			() => 5 as unknown as string,
			() => {
				throw new Error('CANARY');
			}
		];

		for (const key of bad) {
			const { limiter } = setup({ key });
			let caught: unknown;
			try {
				limiter.consume('pipeline', CTX);
			} catch (error) {
				caught = error;
			}
			expect(caught).toBeInstanceOf(LimiterUnavailableError);
			expect((caught as LimiterUnavailableError).category).toBe('bad_key');
			expect(limiter.size()).toBe(0);
			expect(JSON.stringify(caught)).not.toContain('CANARY');
		}
		const { limiter } = setup();
		expect(() => limiter.consume('', CTX)).toThrow(LimiterUnavailableError);
	});

	it('given a clock that throws or returns a non-number, when consumed, then it throws exception and creates no entry', () => {
		const clocks: Array<() => number> = [
			() => {
				throw new Error('CANARY');
			},
			() => Number.NaN,
			() => Number.POSITIVE_INFINITY,
			() => '5' as unknown as number
		];

		for (const now of clocks) {
			const limiter = createMemoryLimiter({ name: 'chat-hour', limit: 1, windowMs: 1_000, now });
			let caught: unknown;
			try {
				limiter.consume('k', CTX);
			} catch (error) {
				caught = error;
			}
			expect(caught).toBeInstanceOf(LimiterUnavailableError);
			expect((caught as LimiterUnavailableError).category).toBe('exception');
			expect(limiter.size()).toBe(0);
			expect(JSON.stringify(caught)).not.toContain('CANARY');
		}
	});
});

describe('createMemoryLimiter bounded memory', () => {
	it('given evict-oldest and a full table of live keys, when a new key arrives, then the oldest entry is dropped and the size stays at the cap', () => {
		const { limiter, consume, clock } = setup({ maxKeys: 3, limit: 1 });

		consume('k1');
		clock.now += 1;
		consume('k2');
		clock.now += 1;
		consume('k3');
		clock.now += 1;
		const fresh = consume('k4');
		const k2 = consume('k2');
		const k1 = consume('k1');

		expect(fresh.allowed).toBe(true);
		expect(k2.allowed).toBe(false);
		expect(k1.allowed).toBe(true);
		expect(limiter.size()).toBe(3);
	});

	it('given expired and live entries in a full table, when a new key arrives, then only the expired ones are swept and live counters survive', () => {
		const { limiter, consume, clock } = setup({ maxKeys: 3, limit: 1, windowMs: 10_000 });

		consume('k1');
		consume('k2');
		clock.now = T0 + 5_000;
		consume('k3');
		clock.now = T0 + 10_000;
		const fresh = consume('k4');
		const live = consume('k3');

		expect(fresh.allowed).toBe(true);
		expect(live.allowed).toBe(false);
		expect(limiter.size()).toBe(2);
	});

	it('given deny on a full table of live keys, when a new key arrives, then it is refused with the earliest reset and existing keys keep counting', () => {
		const { limiter, consume, clock } = setup({
			maxKeys: 2,
			limit: 2,
			onFull: 'deny',
			windowMs: 10_000
		});

		consume('k1');
		clock.now = T0 + 1_000;
		consume('k2');
		const refused = consume('k3');
		const again = consume('k1');

		expect(refused).toEqual({ allowed: false, remaining: 0, resetAt: T0 + 10_000 });
		expect(again).toEqual({ allowed: true, remaining: 0, resetAt: T0 + 10_000 });
		expect(limiter.size()).toBe(2);
		clock.now = T0 + 10_000;
		expect(consume('k3').allowed).toBe(true);
		expect(limiter.size()).toBe(2);
	});

	it('given thousands of distinct keys offered to a small table, when they all arrive, then the size never exceeds the cap', () => {
		const { limiter, consume, clock } = setup({ maxKeys: 50, limit: 1 });

		for (let i = 0; i < 5_000; i += 1) {
			clock.now = T0 + i;
			consume(`k${i}`);
			expect(limiter.size()).toBeLessThanOrEqual(50);
		}
		expect(limiter.size()).toBe(50);
	});

	it('given entries, when cleared, then the size is zero and counting restarts', () => {
		const { limiter, consume } = setup({ limit: 1 });

		consume('a');
		expect(consume('a').allowed).toBe(false);
		limiter.clear();

		expect(limiter.size()).toBe(0);
		expect(consume('a').allowed).toBe(true);
	});

	it('given the default options, when a limiter is created, then the table cap is the documented default', () => {
		expect(DEFAULT_MEMORY_LIMITER_MAX_KEYS).toBe(10_000);
	});
});

describe('createMemoryLimiter creation', () => {
	it('given the name and phase, when created, then they appear on the limiter and an absent phase stays absent', () => {
		const plain = createMemoryLimiter({ name: 'a', limit: 1, windowMs: 1 });
		const early = createMemoryLimiter({
			name: 'b',
			limit: 1,
			windowMs: 1,
			phase: 'beforeHumanCheck'
		});

		expect(plain.name).toBe('a');
		expect('phase' in plain).toBe(false);
		expect(early.phase).toBe('beforeHumanCheck');
	});

	it('given each documented onFull mode, when created, then it is accepted', () => {
		const modes: MemoryLimiterOnFull[] = ['evict-oldest', 'deny'];
		for (const onFull of modes) {
			expect(() => createMemoryLimiter({ name: 'a', limit: 1, windowMs: 1, onFull })).not.toThrow();
		}
	});

	it('given invalid options, when created, then a TypeError is thrown', () => {
		const base = { name: 'chat-hour', limit: 1, windowMs: 1_000 };
		const bad: Array<Partial<MemoryLimiterOptions>> = [
			{ name: 'Bad Name' },
			{ limit: 0 },
			{ windowMs: 0 },
			{ maxKeys: 0 },
			{ maxKeys: 1_000_001 },
			{ maxKeys: 1.5 },
			{ onFull: 'ignore' as never }
		];

		for (const override of bad) {
			expect(() => createMemoryLimiter({ ...base, ...override }), JSON.stringify(override)).toThrow(
				TypeError
			);
		}
	});
});
