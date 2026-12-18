import { describe, expect, it } from 'vitest';
import { createKeyring, parseRateLimitHeaders } from '../../../lib/providers/keyring.js';
import type {
	HeadersLike,
	KeyLease,
	KeyState,
	KeyStateStore,
	Keyring
} from '../../../lib/providers/types.js';

const T0 = Date.UTC(2026, 11, 19, 11, 0, 0);
const MODEL = 'llama-3.3-70b-versatile';
const HOUR = 3_600_000;
const HUGE_DIGITS = '9'.repeat(400);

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

function leaseOf(result: { lease: KeyLease | null }): KeyLease {
	if (!result.lease) throw new Error('expected a lease');
	return result.lease;
}

function recordingStore() {
	const writes: Array<{ key: string; state: KeyState; ttlMs: number }> = [];
	const entries = new Map<string, KeyState>();
	const store: KeyStateStore = {
		get: (key) => entries.get(key),
		set(key, state, ttlMs) {
			writes.push({ key, state: { ...state }, ttlMs });
			entries.set(key, { ...state });
		}
	};
	return { store, writes };
}

async function rateLimit(
	ring: Keyring,
	values: Record<string, string>,
	status = 429
): Promise<ReturnType<Keyring['record']>> {
	const lease = leaseOf(await ring.acquire(MODEL));
	return ring.record(lease, { status, headers: headers(values) });
}

describe('header parsing never yields non-finite waits', () => {
	it('given retry-after or reset values too large to represent, when parsed, then they are ignored like malformed values', () => {
		const parsed = parseRateLimitHeaders(
			headers({
				'retry-after': HUGE_DIGITS,
				'x-ratelimit-reset-requests': `${HUGE_DIGITS}s`,
				'x-ratelimit-reset-tokens': `${HUGE_DIGITS}h${HUGE_DIGITS}m`,
				'x-ratelimit-remaining-requests': '3'
			}),
			T0
		);

		expect(parsed).toStrictEqual({ remainingRequests: 3 });
		expect(parseRateLimitHeaders(headers({ 'retry-after': '1e999' }), T0)).toStrictEqual({});
	});

	it('given a retry-after date or number that is huge but finite, when parsed, then the value is read as is and left for the keyring to cap', () => {
		const farDate = parseRateLimitHeaders(
			headers({ 'retry-after': 'Fri, 01 Jan 9999 00:00:00 GMT' }),
			T0
		);
		const days = parseRateLimitHeaders(headers({ 'retry-after': '864000' }), T0);

		expect(Number.isFinite(farDate.retryAfterMs)).toBe(true);
		expect(farDate.retryAfterMs).toBeGreaterThan(HOUR);
		expect(days.retryAfterMs).toBe(864_000_000);
	});
});

describe('cooldown cap', () => {
	it('given a 429 with a retry-after far beyond the cap, when recorded, then the key cools for at most the default hour and returns after it', async () => {
		const time = clock();
		const ring = createKeyring(['gsk_a'], { now: time.now });

		const headroom = await rateLimit(ring, { 'retry-after': '864000' });

		expect(headroom.cooldownMs).toBe(HOUR);
		time.advance(HOUR - 1);
		expect(await ring.acquire(MODEL)).toMatchObject({ lease: null, retryAfterMs: 1 });
		time.advance(1);
		expect(leaseOf(await ring.acquire(MODEL)).key).toBe('gsk_a');
	});

	it('given a retry-after as a far future HTTP date or an unrepresentable number, when recorded, then the date is capped and the number falls back to the default cooldown', async () => {
		const dated = createKeyring(['gsk_a'], { now: clock().now });
		expect(
			(await rateLimit(dated, { 'retry-after': 'Fri, 01 Jan 9999 00:00:00 GMT' })).cooldownMs
		).toBe(HOUR);

		const garbage = createKeyring(['gsk_a'], { now: clock().now, defaultCooldownMs: 7000 });
		expect((await rateLimit(garbage, { 'retry-after': HUGE_DIGITS })).cooldownMs).toBe(7000);
	});

	it('given maxCooldownMs, when a longer cooldown is learned, then the configured cap applies to retry-after, the default cooldown and the invalid-key cooldown', async () => {
		const options = {
			now: clock().now,
			maxCooldownMs: 60_000,
			defaultCooldownMs: 500_000,
			invalidKeyCooldownMs: 800_000
		};
		expect(
			(await rateLimit(createKeyring(['gsk_a'], options), { 'retry-after': '3600' })).cooldownMs
		).toBe(60_000);
		expect((await rateLimit(createKeyring(['gsk_a'], options), {})).cooldownMs).toBe(60_000);
		expect((await rateLimit(createKeyring(['gsk_a'], options), {}, 401)).cooldownMs).toBe(60_000);
		expect(
			(await rateLimit(createKeyring(['gsk_a'], options), { 'retry-after': '5' })).cooldownMs
		).toBe(5000);
	});

	it('given a reset time far beyond the cap and no requests left, when recorded, then the key waits at most the cap', async () => {
		const time = clock();
		const ring = createKeyring(['gsk_a'], { now: time.now });

		const headroom = await rateLimit(
			ring,
			{ 'x-ratelimit-remaining-requests': '0', 'x-ratelimit-reset-requests': '48h' },
			200
		);

		expect(headroom.resetRequestsMs).toBe(HOUR);
		expect(await ring.acquire(MODEL)).toMatchObject({ lease: null, retryAfterMs: HOUR });
		time.advance(HOUR);
		expect(leaseOf(await ring.acquire(MODEL)).key).toBe('gsk_a');
	});

	it('given no cap option, when keys are created with a bad one, then it throws', () => {
		for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '3600000']) {
			expect(() => createKeyring(['gsk_a'], { maxCooldownMs: bad as unknown as number })).toThrow(
				TypeError
			);
		}
	});
});

describe('state store time to live cap', () => {
	it('given a cooldown or reset far beyond the cap, when state is stored, then the time to live is at most the cap', async () => {
		const time = clock();
		const { store, writes } = recordingStore();
		const ring = createKeyring([{ key: 'gsk_a', group: 'org' }], { now: time.now, store });

		await rateLimit(ring, { 'retry-after': '864000' });
		await rateLimit(
			createKeyring([{ key: 'gsk_a', group: 'org-2' }], { now: time.now, store }),
			{ 'x-ratelimit-remaining-requests': '0', 'x-ratelimit-reset-requests': '99h' },
			200
		);

		expect(writes).toHaveLength(2);
		for (const write of writes) {
			expect(write.ttlMs).toBeLessThanOrEqual(HOUR);
			expect(write.state.coolUntil ?? write.state.resetRequestsAt ?? 0).toBeLessThanOrEqual(
				T0 + HOUR
			);
		}
		expect(writes[0].ttlMs).toBe(HOUR);
	});

	it('given ordinary headers and a configured cap, when state is stored, then the default time to live is kept and the cap still bounds a larger state time to live', async () => {
		const time = clock();
		const first = recordingStore();
		const ring = createKeyring([{ key: 'gsk_a', group: 'org' }], {
			now: time.now,
			store: first.store
		});
		await rateLimit(
			ring,
			{ 'x-ratelimit-remaining-requests': '5', 'x-ratelimit-reset-requests': '10s' },
			200
		);
		expect(first.writes[0].ttlMs).toBe(300_000);

		const second = recordingStore();
		const wide = createKeyring([{ key: 'gsk_a', group: 'org' }], {
			now: time.now,
			store: second.store,
			stateTtlMs: 2 * HOUR,
			maxCooldownMs: HOUR
		});
		await rateLimit(wide, { 'x-ratelimit-remaining-requests': '5' }, 200);
		expect(second.writes[0].ttlMs).toBe(HOUR);
	});
});

describe('key groups with a state store', () => {
	it('given requireGroups and a state store, when a key has no group, then it throws; with every key grouped it is accepted', () => {
		const { store } = recordingStore();

		expect(() => createKeyring(['gsk_a'], { store, requireGroups: true })).toThrow(TypeError);
		expect(() =>
			createKeyring([{ key: 'gsk_a', group: 'org' }, { key: 'gsk_b' }], {
				store,
				requireGroups: true
			})
		).toThrow(TypeError);
		expect(() =>
			createKeyring(
				[
					{ key: 'gsk_a', group: 'org' },
					{ key: 'gsk_b', group: 'org' }
				],
				{ store, requireGroups: true }
			)
		).not.toThrow();
	});

	it('given requireGroups without a state store or not set, when keys have no group, then they are accepted and still rotate', async () => {
		const { store } = recordingStore();

		expect(() => createKeyring(['gsk_a'], { requireGroups: true })).not.toThrow();
		expect(() => createKeyring(['gsk_a'], { store })).not.toThrow();
		expect(() => createKeyring(['gsk_a'], { store, requireGroups: false })).not.toThrow();
		const ring = createKeyring(['gsk_a', 'gsk_b'], { store });
		expect(leaseOf(await ring.acquire(MODEL)).key).toBe('gsk_a');
	});
});
