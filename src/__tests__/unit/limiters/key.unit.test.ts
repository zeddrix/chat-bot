import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	LIMITER_NAME_PATTERN,
	LimiterUnavailableError,
	MAX_LIMITER_KEY_CHARS,
	MAX_LIMITER_LIMIT,
	MAX_LIMITER_WINDOW_MS,
	MIN_LIMITER_SECRET_CHARS,
	assertLimiterWindow,
	hashLimiterKey,
	resolveLimiterKey,
	type LimiterFailureCategory,
	type LimiterWindowOptions
} from '$lib/limiters/key.js';

let consoleSpies: Array<ReturnType<typeof vi.spyOn>> = [];

beforeEach(() => {
	consoleSpies = [vi.spyOn(console, 'error'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'log')];
});

afterEach(() => {
	const calls = consoleSpies.map((spy) => spy.mock.calls.length);
	vi.restoreAllMocks();
	expect(calls).toEqual([0, 0, 0]);
});

const SECRET = 'unit-secret-0123456789';
const CTX = { userId: 'u1', clientId: '203.0.113.9' };

function oracle(secret: string, limiter: string, key: string): string {
	return createHmac('sha256', secret)
		.update(JSON.stringify([limiter, key]))
		.digest('hex');
}

describe('hashLimiterKey', () => {
	it('given a secret, limiter and key, when hashed, then it equals an independent HMAC-SHA-256 hex of the JSON pair', async () => {
		for (const key of ['user-1', '203.0.113.9', '2001:db8::1', 'émoji 😀', 'a\nb', '']) {
			expect(await hashLimiterKey(SECRET, 'chat-hour', key)).toBe(oracle(SECRET, 'chat-hour', key));
		}
	});

	it('given any input, when hashed, then the output is 64 lower case hex characters and never contains the key', async () => {
		const hashed = await hashLimiterKey(SECRET, 'chat-hour', 'user-12345@example.com');

		expect(hashed).toMatch(/^[0-9a-f]{64}$/);
		expect(hashed).not.toContain('12345');
	});

	it('given a changed secret, limiter or key, when hashed, then each change gives a different value', async () => {
		const base = await hashLimiterKey(SECRET, 'chat-hour', 'k');

		expect(await hashLimiterKey(`${SECRET}x`, 'chat-hour', 'k')).not.toBe(base);
		expect(await hashLimiterKey(SECRET, 'chat-day', 'k')).not.toBe(base);
		expect(await hashLimiterKey(SECRET, 'chat-hour', 'K')).not.toBe(base);
		expect(await hashLimiterKey(SECRET, 'chat-hour', 'k')).toBe(base);
	});

	it('given a limiter and key whose concatenations are equal, when hashed, then the pair encoding keeps them apart', async () => {
		const one = await hashLimiterKey(SECRET, 'a', 'b\nc');
		const two = await hashLimiterKey(SECRET, 'a\nb', 'c');
		const three = await hashLimiterKey(SECRET, 'ab', 'c');
		const four = await hashLimiterKey(SECRET, 'a', 'bc');

		expect(new Set([one, two, three, four]).size).toBe(4);
	});
});

describe('LimiterUnavailableError', () => {
	it('given a category, when constructed, then the message is fixed, the category is kept and nothing else is exposed', () => {
		const categories: LimiterFailureCategory[] = [
			'rpc_error',
			'malformed',
			'timeout',
			'exception',
			'bad_key'
		];
		for (const category of categories) {
			expect(new LimiterUnavailableError(category).category).toBe(category);
		}
		const error = new LimiterUnavailableError('rpc_error');

		expect(error).toBeInstanceOf(Error);
		expect(error.message).toBe('rate limiter unavailable');
		expect(error.name).toBe('LimiterUnavailableError');
		expect(error.category).toBe('rpc_error');
		expect(Object.keys(error).sort()).toEqual(['category', 'name']);
		expect(error.cause).toBeUndefined();
	});
});

describe('resolveLimiterKey', () => {
	it('given no own key function, when resolved, then the pipeline key is returned', () => {
		expect(resolveLimiterKey('pipeline-key', CTX)).toBe('pipeline-key');
	});

	it('given an own key function, when resolved, then it wins over the pipeline key and receives the context', () => {
		const seen: unknown[] = [];
		const key = resolveLimiterKey('pipeline-key', CTX, (ctx) => {
			seen.push(ctx);
			return `ip:${ctx.clientId}`;
		});

		expect(key).toBe('ip:203.0.113.9');
		expect(seen).toEqual([CTX]);
	});

	it('given a key at the length cap and one over it, when resolved, then the cap passes and the excess is refused', () => {
		expect(resolveLimiterKey('k'.repeat(MAX_LIMITER_KEY_CHARS), CTX)).toHaveLength(
			MAX_LIMITER_KEY_CHARS
		);
		expect(() => resolveLimiterKey('k'.repeat(MAX_LIMITER_KEY_CHARS + 1), CTX)).toThrow(
			LimiterUnavailableError
		);
	});

	it('given an empty, non-string or throwing key, when resolved, then it throws bad_key with no detail from the cause', () => {
		const bad: Array<(ctx: unknown) => string> = [
			() => '',
			() => 5 as unknown as string,
			() => null as unknown as string,
			() => {
				throw new Error('CANARY-from-key-function');
			}
		];

		for (const own of bad) {
			let caught: unknown;
			try {
				resolveLimiterKey('ok', CTX, own);
			} catch (error) {
				caught = error;
			}
			expect(caught).toBeInstanceOf(LimiterUnavailableError);
			expect((caught as LimiterUnavailableError).category).toBe('bad_key');
			expect(String((caught as Error).stack)).not.toContain('CANARY');
			expect(JSON.stringify(caught)).not.toContain('CANARY');
		}
		expect(() => resolveLimiterKey('', CTX)).toThrow(LimiterUnavailableError);
		expect(() => resolveLimiterKey(7 as unknown as string, CTX)).toThrow(LimiterUnavailableError);
	});
});

describe('limiter bounds', () => {
	it('given the documented bounds, when they are read, then they are the numbers the migration enforces', () => {
		expect(MAX_LIMITER_LIMIT).toBe(1_000_000);
		expect(MAX_LIMITER_WINDOW_MS).toBe(31_536_000_000);
		expect(MIN_LIMITER_SECRET_CHARS).toBe(16);
		expect(MAX_LIMITER_KEY_CHARS).toBe(256);
	});
});

describe('assertLimiterWindow', () => {
	const good: LimiterWindowOptions = { name: 'chat-hour', limit: 20, windowMs: 3_600_000 };

	it('given valid options at their bounds, when asserted, then nothing is thrown', () => {
		expect(() => assertLimiterWindow(good)).not.toThrow();
		expect(() => assertLimiterWindow({ ...good, name: 'a', limit: 1, windowMs: 1 })).not.toThrow();
		expect(() =>
			assertLimiterWindow({
				...good,
				name: 'a'.repeat(64),
				limit: MAX_LIMITER_LIMIT,
				windowMs: MAX_LIMITER_WINDOW_MS,
				phase: 'beforeHumanCheck',
				key: () => 'k',
				now: () => 0
			})
		).not.toThrow();
		expect(LIMITER_NAME_PATTERN.test('chat.hour:ip_1-x')).toBe(true);
		expect(LIMITER_NAME_PATTERN.test('chat hour')).toBe(false);
	});

	it('given each invalid option, when asserted, then a TypeError is thrown', () => {
		const cases: Array<Record<string, unknown>> = [
			{ name: '' },
			{ name: 'Chat' },
			{ name: 'a'.repeat(65) },
			{ name: 'a b' },
			{ name: '-lead' },
			{ name: 5 },
			{ limit: 0 },
			{ limit: 1.5 },
			{ limit: MAX_LIMITER_LIMIT + 1 },
			{ limit: Number.NaN },
			{ limit: '5' },
			{ windowMs: 0 },
			{ windowMs: 0.5 },
			{ windowMs: MAX_LIMITER_WINDOW_MS + 1 },
			{ windowMs: Number.POSITIVE_INFINITY },
			{ phase: 'late' },
			{ key: 'ctx.clientId' },
			{ now: 5 }
		];

		for (const override of cases) {
			expect(
				() => assertLimiterWindow({ ...good, ...override } as never),
				JSON.stringify(override)
			).toThrow(TypeError);
		}
	});
});
