import { describe, expect, it } from 'vitest';
import {
	createKeyring,
	createMemoryKeyStateStore,
	parseRateLimitHeaders
} from '../../../lib/providers/keyring.js';
import type {
	HeadersLike,
	KeyAcquireResult,
	KeyLease,
	KeyState,
	KeyStateStore,
	Keyring
} from '../../../lib/providers/types.js';

const T0 = Date.UTC(2026, 11, 19, 8, 0, 0);
const MODEL = 'llama-3.3-70b-versatile';

function clock(start = T0) {
	let current = start;
	return {
		now: () => current,
		advance(ms: number) {
			current += ms;
		}
	};
}

function headers(values: Record<string, string>): HeadersLike {
	const lower = new Map(Object.entries(values).map(([k, v]) => [k.toLowerCase(), v]));
	return { get: (name: string) => lower.get(name.toLowerCase()) ?? null };
}

function lease(result: KeyAcquireResult): KeyLease {
	if (!result.lease) throw new Error(`expected a lease, got ${JSON.stringify(result)}`);
	return result.lease;
}

async function prime(ring: Keyring, index: number, values: Record<string, string>) {
	const exclude = new Set(
		Array.from({ length: ring.size }, (_, i) => i).filter((i) => i !== index)
	);
	const got = lease(await ring.acquire(MODEL, exclude));
	expect(got.index).toBe(index);
	return ring.record(got, { status: 200, headers: headers(values) });
}

async function settles<T>(promise: Promise<T>, ms = 1000): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadlock = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error('deadlock: did not settle')), ms);
	});
	try {
		return await Promise.race([promise, deadlock]);
	} finally {
		clearTimeout(timer);
	}
}

const ONE_LEFT = {
	'x-ratelimit-remaining-requests': '1',
	'x-ratelimit-reset-requests': '9s'
};

describe('parseRateLimitHeaders', () => {
	it('given Groq remaining and reset headers, when parsed, then counts and reset durations in milliseconds are read', () => {
		expect(
			parseRateLimitHeaders(
				headers({
					'x-ratelimit-remaining-requests': '14370',
					'x-ratelimit-remaining-tokens': '5995',
					'x-ratelimit-reset-requests': '2m59.56s',
					'x-ratelimit-reset-tokens': '7.66s'
				})
			)
		).toStrictEqual({
			remainingRequests: 14370,
			remainingTokens: 5995,
			resetRequestsMs: 179560,
			resetTokensMs: 7660
		});
		expect(
			parseRateLimitHeaders(
				headers({ 'x-ratelimit-reset-requests': '1h2m3s', 'x-ratelimit-reset-tokens': '250ms' })
			)
		).toStrictEqual({ resetRequestsMs: 3723000, resetTokensMs: 250 });
	});

	it('given retry-after in seconds or as an HTTP date, when parsed, then the wait is read in milliseconds', () => {
		expect(parseRateLimitHeaders(headers({ 'retry-after': '30' }), T0)).toStrictEqual({
			retryAfterMs: 30000
		});
		expect(parseRateLimitHeaders(headers({ 'retry-after': '1.5' }), T0)).toStrictEqual({
			retryAfterMs: 1500
		});
		const date = new Date(T0 + 45000).toUTCString();
		expect(parseRateLimitHeaders(headers({ 'retry-after': date }), T0)).toStrictEqual({
			retryAfterMs: 45000
		});
		const past = new Date(T0 - 5000).toUTCString();
		expect(parseRateLimitHeaders(headers({ 'retry-after': past }), T0)).toStrictEqual({
			retryAfterMs: 0
		});
	});

	it('given missing, negative or malformed headers, when parsed, then they are ignored', () => {
		expect(parseRateLimitHeaders(headers({}))).toStrictEqual({});
		expect(
			parseRateLimitHeaders(
				headers({
					'x-ratelimit-remaining-requests': 'lots',
					'x-ratelimit-remaining-tokens': '-4',
					'x-ratelimit-reset-requests': '3 minutes',
					'x-ratelimit-reset-tokens': '',
					'retry-after': 'soon'
				})
			)
		).toStrictEqual({});
	});
});

describe('createKeyring', () => {
	it('given no keys, an empty key or a bad threshold, when created, then it throws', () => {
		expect(() => createKeyring([])).toThrow(TypeError);
		expect(() => createKeyring(['gsk_a', ''])).toThrow(TypeError);
		expect(() => createKeyring([{ key: 'gsk_a', group: '' }])).toThrow(TypeError);
		expect(() => createKeyring(['gsk_a'], { minRemainingRequests: -1 })).toThrow(TypeError);
		expect(createKeyring(['gsk_a', { key: 'gsk_b', group: 'org-1' }]).size).toBe(2);
	});

	it('given keys with no learned state, when acquired one after another, then they rotate round robin', async () => {
		const c = clock();
		const ring = createKeyring(['gsk_a', 'gsk_b', 'gsk_c'], { now: c.now });
		const order: number[] = [];
		for (let i = 0; i < 4; i += 1) {
			const got = lease(await ring.acquire(MODEL));
			order.push(got.index);
			await ring.record(got, { status: 200, headers: headers({}) });
		}
		expect(order).toEqual([0, 1, 2, 0]);
	});

	it('given learned remaining counts, when a key is acquired, then the key with the most headroom wins and its key and send time are leased', async () => {
		const c = clock();
		const ring = createKeyring(['gsk_a', 'gsk_b', 'gsk_c'], { now: c.now });
		await prime(ring, 0, { 'x-ratelimit-remaining-requests': '40' });
		await prime(ring, 1, { 'x-ratelimit-remaining-requests': '900' });
		await prime(ring, 2, { 'x-ratelimit-remaining-requests': '12' });

		const got = lease(await ring.acquire(MODEL));
		expect(got).toStrictEqual({ index: 1, key: 'gsk_b', model: MODEL, sentAt: T0 });
	});

	it('given a key below the request or token threshold, when acquired, then it is skipped until its reset time passes', async () => {
		const c = clock();
		const ring = createKeyring(['gsk_a', 'gsk_b'], {
			now: c.now,
			minRemainingRequests: 2,
			minRemainingTokens: 500
		});
		await prime(ring, 0, {
			'x-ratelimit-remaining-requests': '1',
			'x-ratelimit-reset-requests': '10s'
		});
		await prime(ring, 1, {
			'x-ratelimit-remaining-requests': '50',
			'x-ratelimit-remaining-tokens': '100',
			'x-ratelimit-reset-tokens': '20s'
		});

		expect(await ring.acquire(MODEL)).toStrictEqual({ lease: null, retryAfterMs: 10000 });
		c.advance(10000);
		expect(lease(await ring.acquire(MODEL)).index).toBe(0);
		c.advance(10000);
		const exclude = new Set([0]);
		expect(lease(await ring.acquire(MODEL, exclude)).index).toBe(1);
	});

	it('given a 429 with retry-after, when recorded, then the key cools for that long, is skipped meanwhile and returns when the cooldown expires', async () => {
		const c = clock();
		const ring = createKeyring(['gsk_a', 'gsk_b'], { now: c.now });
		const first = lease(await ring.acquire(MODEL));
		const headroom = await ring.record(first, {
			status: 429,
			headers: headers({ 'retry-after': '30' })
		});

		expect(headroom).toMatchObject({ keyIndex: 0, cooldownMs: 30000 });
		for (let i = 0; i < 3; i += 1) {
			const got = lease(await ring.acquire(MODEL));
			expect(got.index).toBe(1);
			await ring.record(got, { status: 200, headers: headers({}) });
		}
		c.advance(29999);
		expect(await ring.acquire(MODEL, new Set([1]))).toStrictEqual({
			lease: null,
			retryAfterMs: 1
		});
		c.advance(1);
		expect(lease(await ring.acquire(MODEL, new Set([1]))).index).toBe(0);
	});

	it('given a 429 without retry-after, when recorded, then the default cooldown applies; a 401 cools the key for the invalid-key cooldown', async () => {
		const c = clock();
		const ring = createKeyring(['gsk_a', 'gsk_b'], {
			now: c.now,
			defaultCooldownMs: 5000,
			invalidKeyCooldownMs: 600000
		});
		const a = lease(await ring.acquire(MODEL));
		expect(await ring.record(a, { status: 429, headers: null })).toMatchObject({
			keyIndex: 0,
			cooldownMs: 5000
		});
		const b = lease(await ring.acquire(MODEL));
		expect(await ring.record(b, { status: 401, headers: headers({}) })).toMatchObject({
			keyIndex: 1,
			cooldownMs: 600000
		});
		expect(await ring.acquire(MODEL)).toStrictEqual({ lease: null, retryAfterMs: 5000 });
		c.advance(5000);
		expect(lease(await ring.acquire(MODEL)).index).toBe(0);
	});

	it('given a key already cooling for a long time, when a later 429 with a shorter retry-after is recorded, then the longer cooldown stays', async () => {
		const c = clock();
		const ring = createKeyring(['gsk_a'], { now: c.now });
		const first = lease(await ring.acquire(MODEL));
		const second = lease(await ring.acquire(MODEL));

		await ring.record(first, { status: 429, headers: headers({ 'retry-after': '60' }) });
		const shorter = await ring.record(second, {
			status: 429,
			headers: headers({ 'retry-after': '5' })
		});

		expect(shorter.cooldownMs).toBe(60000);
		expect(await ring.acquire(MODEL)).toStrictEqual({ lease: null, retryAfterMs: 60000 });
	});

	it('given every key cooling, when acquired, then no lease is given and the wait is the earliest cooldown end', async () => {
		const c = clock();
		const ring = createKeyring(['gsk_a', 'gsk_b', 'gsk_c'], { now: c.now });
		for (const wait of ['40', '15', '25']) {
			const got = lease(await ring.acquire(MODEL));
			await ring.record(got, { status: 429, headers: headers({ 'retry-after': wait }) });
		}
		expect(await ring.acquire(MODEL)).toStrictEqual({ lease: null, retryAfterMs: 15000 });
		c.advance(10000);
		expect(await ring.acquire(MODEL)).toStrictEqual({ lease: null, retryAfterMs: 5000 });
		expect(await ring.acquire(MODEL, new Set([1]))).toStrictEqual({
			lease: null,
			retryAfterMs: 15000
		});
		expect(await ring.acquire(MODEL, new Set([0, 1, 2]))).toStrictEqual({ lease: null });
	});

	it('given concurrent acquires and keys with one request left each, when leased before any response, then each lease takes a different key and the third finds none', async () => {
		const c = clock();
		const ring = createKeyring(['gsk_a', 'gsk_b'], { now: c.now });
		await prime(ring, 0, {
			'x-ratelimit-remaining-requests': '1',
			'x-ratelimit-reset-requests': '8s'
		});
		await prime(ring, 1, {
			'x-ratelimit-remaining-requests': '1',
			'x-ratelimit-reset-requests': '6s'
		});

		const [x, y, z] = await Promise.all([
			ring.acquire(MODEL),
			ring.acquire(MODEL),
			ring.acquire(MODEL)
		]);
		expect([lease(x).index, lease(y).index].sort()).toEqual([0, 1]);
		expect(z).toStrictEqual({ lease: null, retryAfterMs: 6000 });

		ring.release(lease(x));
		expect(lease(await ring.acquire(MODEL)).index).toBe(lease(x).index);
	});

	it('given a lease recorded or released twice, when acquired again, then the in-flight reservation is freed only once', async () => {
		const c = clock();
		const ring = createKeyring(['gsk_a'], { now: c.now });
		await prime(ring, 0, {
			'x-ratelimit-remaining-requests': '2',
			'x-ratelimit-reset-requests': '9s'
		});

		const first = lease(await ring.acquire(MODEL));
		const second = lease(await ring.acquire(MODEL));
		expect(await ring.acquire(MODEL)).toStrictEqual({ lease: null, retryAfterMs: 9000 });

		ring.release(first);
		ring.release(first);
		await ring.record(first, { status: 200, headers: headers({}) });
		const third = lease(await ring.acquire(MODEL));
		expect(await ring.acquire(MODEL)).toStrictEqual({ lease: null, retryAfterMs: 9000 });
		ring.release(second);
		ring.release(third);
	});

	it('given responses that arrive out of order, when recorded, then an older observation never overwrites newer counts but its cooldown still applies', async () => {
		const c = clock();
		const ring = createKeyring(['gsk_a', 'gsk_b'], { now: c.now });
		const older = lease(await ring.acquire(MODEL, new Set([1])));
		c.advance(100);
		const newer = lease(await ring.acquire(MODEL, new Set([1])));
		expect(newer.sentAt).toBeGreaterThan(older.sentAt);

		await ring.record(newer, {
			status: 200,
			headers: headers({ 'x-ratelimit-remaining-requests': '3' })
		});
		const stale = await ring.record(older, {
			status: 200,
			headers: headers({ 'x-ratelimit-remaining-requests': '90' })
		});
		expect(stale).toMatchObject({ keyIndex: 0, remainingRequests: 3 });

		await prime(ring, 1, { 'x-ratelimit-remaining-requests': '50' });
		expect(lease(await ring.acquire(MODEL)).index).toBe(1);

		const late429 = lease(await ring.acquire(MODEL, new Set([1])));
		c.advance(100);
		const fresh = lease(await ring.acquire(MODEL, new Set([1])));
		await ring.record(fresh, {
			status: 200,
			headers: headers({ 'x-ratelimit-remaining-requests': '70' })
		});
		await ring.record(late429, { status: 429, headers: headers({ 'retry-after': '20' }) });
		expect(await ring.acquire(MODEL, new Set([1]))).toStrictEqual({
			lease: null,
			retryAfterMs: 20000
		});
	});

	it('given keys in one organization group, when one is rate limited, then the whole group cools and a key in another group is used', async () => {
		const c = clock();
		const ring = createKeyring(
			[
				{ key: 'gsk_a', group: 'org-1' },
				{ key: 'gsk_b', group: 'org-1' },
				{ key: 'gsk_c', group: 'org-2' }
			],
			{ now: c.now }
		);
		const a = lease(await ring.acquire(MODEL, new Set([1, 2])));
		await ring.record(a, { status: 429, headers: headers({ 'retry-after': '60' }) });

		expect(await ring.acquire(MODEL, new Set([2]))).toStrictEqual({
			lease: null,
			retryAfterMs: 60000
		});
		expect(lease(await ring.acquire(MODEL)).index).toBe(2);
	});

	it('given a model is rate limited on a key, when another model is acquired, then that model still uses the key', async () => {
		const c = clock();
		const ring = createKeyring(['gsk_a'], { now: c.now });
		const big = lease(await ring.acquire(MODEL));
		await ring.record(big, { status: 429, headers: headers({ 'retry-after': '30' }) });

		expect(await ring.acquire(MODEL)).toStrictEqual({ lease: null, retryAfterMs: 30000 });
		expect(lease(await ring.acquire('llama-3.1-8b-instant')).index).toBe(0);
	});

	it('given two keyrings sharing a state store, when one learns a key is cooling, then the other skips it', async () => {
		const c = clock();
		const store = createMemoryKeyStateStore(c.now);
		const isolateA = createKeyring(['gsk_a', 'gsk_b'], { now: c.now, store });
		const isolateB = createKeyring(['gsk_a', 'gsk_b'], { now: c.now, store });
		const got = lease(await isolateA.acquire(MODEL, new Set([1])));
		await isolateA.record(got, { status: 429, headers: headers({ 'retry-after': '45' }) });

		expect(lease(await isolateB.acquire(MODEL)).index).toBe(1);
		expect(await isolateB.acquire(MODEL, new Set([1]))).toStrictEqual({
			lease: null,
			retryAfterMs: 45000
		});
	});

	it('given a memory store, when an entry outlives its time to live, then it is forgotten', async () => {
		const c = clock();
		const store = createMemoryKeyStateStore(c.now);
		const state: KeyState = { remainingRequests: 4, observedAt: T0 };
		await store.set('k', state, 1000);
		expect(await store.get('k')).toStrictEqual(state);
		c.advance(1001);
		expect(await store.get('k')).toBeUndefined();
	});

	it('given a store that throws, when keys are acquired and recorded, then rotation still works from local state', async () => {
		const c = clock();
		const broken: KeyStateStore = {
			get() {
				throw new Error('store down');
			},
			async set() {
				throw new Error('store down');
			}
		};
		const ring = createKeyring(['gsk_a', 'gsk_b'], { now: c.now, store: broken });
		const got = lease(await ring.acquire(MODEL));
		await ring.record(got, { status: 429, headers: headers({ 'retry-after': '10' }) });
		expect(lease(await ring.acquire(MODEL)).index).toBe(1 - got.index);
	});

	it('given a store whose get re-enters acquire, when keys with one request left are acquired, then nothing deadlocks, no key is leased twice and no reservation is lost', async () => {
		const c = clock();
		const inner = createMemoryKeyStateStore(c.now);
		let ring: Keyring | null = null;
		let reenter = false;
		let nested: KeyAcquireResult | null = null;
		const store: KeyStateStore = {
			async get(key) {
				if (reenter && ring) {
					reenter = false;
					nested = await ring.acquire(MODEL);
				}
				return inner.get(key);
			},
			set: (key, state, ttl) => inner.set(key, state, ttl)
		};
		const active = createKeyring(['gsk_a', 'gsk_b'], { now: c.now, store });
		ring = active;
		await prime(active, 0, ONE_LEFT);
		await prime(active, 1, ONE_LEFT);

		reenter = true;
		const outer = await settles(active.acquire(MODEL));

		expect(nested).not.toBeNull();
		const inside = lease(nested as unknown as KeyAcquireResult);
		expect(lease(outer).index).not.toBe(inside.index);
		expect(await settles(active.acquire(MODEL))).toStrictEqual({ lease: null, retryAfterMs: 9000 });

		active.release(lease(outer));
		active.release(inside);
		const again = [lease(await active.acquire(MODEL)), lease(await active.acquire(MODEL))];
		expect(again.map((l) => l.index).sort()).toEqual([0, 1]);
		expect(await active.acquire(MODEL)).toStrictEqual({ lease: null, retryAfterMs: 9000 });
	});

	it('given a store whose set re-enters record, when two leased keys are recorded, then nothing deadlocks, both reservations are freed once and no key can be leased twice', async () => {
		const c = clock();
		const inner = createMemoryKeyStateStore(c.now);
		let ring: Keyring | null = null;
		let other: KeyLease | null = null;
		let reenter = false;
		const store: KeyStateStore = {
			get: (key) => inner.get(key),
			async set(key, state, ttl) {
				if (reenter && ring && other) {
					reenter = false;
					await ring.record(other, { status: 200, headers: headers(ONE_LEFT) });
				}
				return inner.set(key, state, ttl);
			}
		};
		const active = createKeyring(['gsk_a', 'gsk_b'], { now: c.now, store });
		ring = active;
		const first = lease(await active.acquire(MODEL));
		const second = lease(await active.acquire(MODEL));
		expect(first.index).not.toBe(second.index);
		other = second;

		reenter = true;
		await settles(active.record(first, { status: 200, headers: headers(ONE_LEFT) }));

		const again = [lease(await active.acquire(MODEL)), lease(await active.acquire(MODEL))];
		expect(again.map((l) => l.index).sort()).toEqual([0, 1]);
		expect(await active.acquire(MODEL)).toStrictEqual({ lease: null, retryAfterMs: 9000 });
	});

	it('given a recorded response, when headroom is returned, then it carries counts and relative resets and never the key', async () => {
		const c = clock();
		const ring = createKeyring(['gsk_secret_value'], { now: c.now });
		const got = lease(await ring.acquire(MODEL));
		const headroom = await ring.record(got, {
			status: 200,
			headers: headers({
				'x-ratelimit-remaining-requests': '7',
				'x-ratelimit-remaining-tokens': '600',
				'x-ratelimit-reset-requests': '3s',
				'x-ratelimit-reset-tokens': '1s'
			})
		});
		expect(headroom).toStrictEqual({
			keyIndex: 0,
			remainingRequests: 7,
			remainingTokens: 600,
			resetRequestsMs: 3000,
			resetTokensMs: 1000
		});
		expect(JSON.stringify(headroom)).not.toContain('gsk_secret_value');
	});
});
