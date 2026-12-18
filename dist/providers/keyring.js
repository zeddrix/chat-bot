const DEFAULT_COOLDOWN_MS = 10_000;
const DEFAULT_INVALID_KEY_COOLDOWN_MS = 600_000;
const DEFAULT_STATE_TTL_MS = 300_000;
const DEFAULT_MAX_COOLDOWN_MS = 3_600_000;
const STORE_PREFIX = 'chat-bot:keyring:';
const DURATION_UNITS = { h: 3_600_000, m: 60_000, s: 1000, ms: 1 };
function parseCount(value) {
    if (value === null || !/^\d+$/.test(value.trim()))
        return undefined;
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) ? parsed : undefined;
}
function parseDuration(value) {
    if (value === null)
        return undefined;
    const text = value.trim();
    if (!text)
        return undefined;
    const part = /(\d+(?:\.\d+)?)(ms|h|m|s)/y;
    let total = 0;
    let consumed = 0;
    while (consumed < text.length) {
        part.lastIndex = consumed;
        const match = part.exec(text);
        if (!match)
            return undefined;
        total += Number(match[1]) * DURATION_UNITS[match[2]];
        consumed = part.lastIndex;
    }
    const rounded = Math.round(total);
    return Number.isFinite(rounded) ? rounded : undefined;
}
function parseRetryAfter(value, nowMs) {
    if (value === null)
        return undefined;
    const text = value.trim();
    if (/^\d+(?:\.\d+)?$/.test(text)) {
        const ms = Math.round(Number(text) * 1000);
        return Number.isFinite(ms) ? ms : undefined;
    }
    if (!text)
        return undefined;
    const date = Date.parse(text);
    const wait = Math.max(0, date - nowMs);
    return Number.isFinite(wait) ? wait : undefined;
}
export function parseRateLimitHeaders(headers, nowMs = Date.now()) {
    const observation = {};
    const remainingRequests = parseCount(headers.get('x-ratelimit-remaining-requests'));
    const remainingTokens = parseCount(headers.get('x-ratelimit-remaining-tokens'));
    const resetRequestsMs = parseDuration(headers.get('x-ratelimit-reset-requests'));
    const resetTokensMs = parseDuration(headers.get('x-ratelimit-reset-tokens'));
    const retryAfterMs = parseRetryAfter(headers.get('retry-after'), nowMs);
    if (remainingRequests !== undefined)
        observation.remainingRequests = remainingRequests;
    if (remainingTokens !== undefined)
        observation.remainingTokens = remainingTokens;
    if (resetRequestsMs !== undefined)
        observation.resetRequestsMs = resetRequestsMs;
    if (resetTokensMs !== undefined)
        observation.resetTokensMs = resetTokensMs;
    if (retryAfterMs !== undefined)
        observation.retryAfterMs = retryAfterMs;
    return observation;
}
export function createMemoryKeyStateStore(now = Date.now) {
    const entries = new Map();
    return {
        get(key) {
            const entry = entries.get(key);
            if (!entry)
                return undefined;
            if (now() >= entry.expiresAt) {
                entries.delete(key);
                return undefined;
            }
            return { ...entry.state };
        },
        set(key, state, ttlMs) {
            entries.set(key, { state: { ...state }, expiresAt: now() + ttlMs });
        }
    };
}
function isNonNegative(value) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}
function normalizeKeys(keys) {
    if (!Array.isArray(keys) || keys.length === 0) {
        throw new TypeError('createKeyring needs at least one key');
    }
    return keys.map((entry) => {
        const candidate = typeof entry === 'string' ? { key: entry } : entry;
        if (typeof candidate !== 'object' ||
            candidate === null ||
            typeof candidate.key !== 'string' ||
            !candidate.key) {
            throw new TypeError('every key must be a non-empty string');
        }
        if (candidate.group !== undefined &&
            (typeof candidate.group !== 'string' || !candidate.group)) {
            throw new TypeError('a key group must be a non-empty string');
        }
        return candidate;
    });
}
async function fingerprint(key) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
    return Array.from(new Uint8Array(digest).slice(0, 8), (byte) => byte.toString(16).padStart(2, '0')).join('');
}
function mergeState(base, incoming) {
    if (!base)
        return incoming;
    if (!incoming)
        return base;
    const newer = incoming.observedAt >= base.observedAt ? incoming : base;
    const older = newer === incoming ? base : incoming;
    const merged = { observedAt: newer.observedAt };
    const requests = newer.remainingRequests !== undefined ? newer : older;
    const tokens = newer.remainingTokens !== undefined ? newer : older;
    if (requests.remainingRequests !== undefined) {
        merged.remainingRequests = requests.remainingRequests;
        if (requests.resetRequestsAt !== undefined)
            merged.resetRequestsAt = requests.resetRequestsAt;
    }
    if (tokens.remainingTokens !== undefined) {
        merged.remainingTokens = tokens.remainingTokens;
        if (tokens.resetTokensAt !== undefined)
            merged.resetTokensAt = tokens.resetTokensAt;
    }
    const coolUntil = Math.max(base.coolUntil ?? 0, incoming.coolUntil ?? 0);
    if (coolUntil > 0)
        merged.coolUntil = coolUntil;
    return merged;
}
export function createKeyring(keys, options = {}) {
    const entries = normalizeKeys(keys);
    const now = options.now ?? Date.now;
    const minRequests = options.minRemainingRequests ?? 1;
    const minTokens = options.minRemainingTokens ?? 1;
    const ttlMs = options.stateTtlMs ?? DEFAULT_STATE_TTL_MS;
    const maxCooldownMs = options.maxCooldownMs ?? DEFAULT_MAX_COOLDOWN_MS;
    const rawDefaultCooldownMs = options.defaultCooldownMs ?? DEFAULT_COOLDOWN_MS;
    const rawInvalidKeyCooldownMs = options.invalidKeyCooldownMs ?? DEFAULT_INVALID_KEY_COOLDOWN_MS;
    if (!isNonNegative(minRequests) || !isNonNegative(minTokens)) {
        throw new TypeError('minimum remaining thresholds must be non-negative numbers');
    }
    if (!isNonNegative(ttlMs) ||
        !isNonNegative(rawDefaultCooldownMs) ||
        !isNonNegative(rawInvalidKeyCooldownMs)) {
        throw new TypeError('durations must be non-negative numbers');
    }
    if (!isNonNegative(maxCooldownMs) || maxCooldownMs === 0) {
        throw new TypeError('maxCooldownMs must be a positive finite number');
    }
    const store = options.store;
    if (store &&
        options.requireGroups === true &&
        entries.some((entry) => entry.group === undefined)) {
        throw new TypeError('every key needs a group when a state store is used with requireGroups');
    }
    const cap = (ms) => Math.min(ms, maxCooldownMs);
    const defaultCooldownMs = cap(rawDefaultCooldownMs);
    const invalidKeyCooldownMs = cap(rawInvalidKeyCooldownMs);
    const slots = new Map();
    const leased = new WeakMap();
    const lastLeased = entries.map(() => -1);
    let leaseCounter = 0;
    let identifiers = null;
    function groupIds() {
        identifiers ??= Promise.all(entries.map(async (entry) => entry.group !== undefined ? `group:${entry.group}` : `key:${await fingerprint(entry.key)}`));
        return identifiers;
    }
    function slotFor(id, model) {
        const name = `${STORE_PREFIX}${id}:${model}`;
        let slot = slots.get(name);
        if (!slot) {
            slot = { id: name, inflight: 0 };
            slots.set(name, slot);
        }
        return slot;
    }
    async function load(slot) {
        if (!store)
            return;
        try {
            const stored = await store.get(slot.id);
            if (stored && typeof stored.observedAt === 'number') {
                slot.state = mergeState(slot.state, stored);
            }
        }
        catch {
            return;
        }
    }
    function wait(slot, at) {
        const state = slot.state;
        if (!state)
            return undefined;
        let until = 0;
        if (state.coolUntil !== undefined && state.coolUntil > at)
            until = Math.max(until, state.coolUntil);
        if (at - state.observedAt < ttlMs) {
            if (state.remainingRequests !== undefined) {
                const resetAt = state.resetRequestsAt ?? state.observedAt + defaultCooldownMs;
                if (resetAt > at && state.remainingRequests - slot.inflight < minRequests) {
                    until = Math.max(until, resetAt);
                }
            }
            if (state.remainingTokens !== undefined) {
                const resetAt = state.resetTokensAt ?? state.observedAt + defaultCooldownMs;
                if (resetAt > at && state.remainingTokens < minTokens)
                    until = Math.max(until, resetAt);
            }
        }
        return until > at ? until - at : undefined;
    }
    function headroomOf(index, slot, at) {
        const headroom = { keyIndex: index };
        const state = slot.state;
        if (!state)
            return headroom;
        if (state.remainingRequests !== undefined)
            headroom.remainingRequests = state.remainingRequests;
        if (state.remainingTokens !== undefined)
            headroom.remainingTokens = state.remainingTokens;
        if (state.resetRequestsAt !== undefined && state.resetRequestsAt > at) {
            headroom.resetRequestsMs = state.resetRequestsAt - at;
        }
        if (state.resetTokensAt !== undefined && state.resetTokensAt > at) {
            headroom.resetTokensMs = state.resetTokensAt - at;
        }
        if (state.coolUntil !== undefined && state.coolUntil > at) {
            headroom.cooldownMs = state.coolUntil - at;
        }
        return headroom;
    }
    function effectiveRequests(slot, at) {
        const state = slot.state;
        if (!state ||
            state.remainingRequests === undefined ||
            at - state.observedAt >= ttlMs ||
            (state.resetRequestsAt !== undefined && state.resetRequestsAt <= at)) {
            return Number.POSITIVE_INFINITY;
        }
        return state.remainingRequests - slot.inflight;
    }
    async function acquire(model, exclude = new Set()) {
        const ids = await groupIds();
        const candidates = entries.map((_, index) => index).filter((index) => !exclude.has(index));
        if (candidates.length === 0)
            return { lease: null };
        const touched = new Map();
        for (const index of candidates)
            touched.set(index, slotFor(ids[index], model));
        await Promise.all([...new Set(touched.values())].map(load));
        const at = now();
        let best = null;
        let earliest;
        for (const index of candidates) {
            const slot = touched.get(index);
            const blocked = wait(slot, at);
            if (blocked !== undefined) {
                earliest = earliest === undefined ? blocked : Math.min(earliest, blocked);
                continue;
            }
            if (best === null) {
                best = index;
                continue;
            }
            const mine = effectiveRequests(slot, at);
            const theirs = effectiveRequests(touched.get(best), at);
            if (mine > theirs || (mine === theirs && lastLeased[index] < lastLeased[best]))
                best = index;
        }
        if (best === null)
            return { lease: null, retryAfterMs: earliest ?? defaultCooldownMs };
        const slot = touched.get(best);
        slot.inflight += 1;
        lastLeased[best] = leaseCounter;
        leaseCounter += 1;
        const lease = { index: best, key: entries[best].key, model, sentAt: at };
        leased.set(lease, { slot, index: best });
        return { lease };
    }
    function free(lease) {
        const record = leased.get(lease);
        if (!record)
            return undefined;
        leased.delete(lease);
        record.slot.inflight = Math.max(0, record.slot.inflight - 1);
        return record;
    }
    async function record(lease, response) {
        const known = free(lease);
        const ids = await groupIds();
        const slot = known?.slot ?? slotFor(ids[lease.index], lease.model);
        const at = now();
        const observation = response.headers ? parseRateLimitHeaders(response.headers, at) : {};
        const incoming = { observedAt: lease.sentAt };
        if (observation.remainingRequests !== undefined) {
            incoming.remainingRequests = observation.remainingRequests;
            if (observation.resetRequestsMs !== undefined) {
                incoming.resetRequestsAt = at + cap(observation.resetRequestsMs);
            }
        }
        if (observation.remainingTokens !== undefined) {
            incoming.remainingTokens = observation.remainingTokens;
            if (observation.resetTokensMs !== undefined) {
                incoming.resetTokensAt = at + cap(observation.resetTokensMs);
            }
        }
        if (response.status === 429) {
            incoming.coolUntil = at + cap(observation.retryAfterMs ?? defaultCooldownMs);
        }
        else if (response.status === 401 || response.status === 403) {
            incoming.coolUntil = at + invalidKeyCooldownMs;
        }
        slot.state = mergeState(slot.state, incoming);
        const headroom = headroomOf(lease.index, slot, at);
        if (store && slot.state) {
            const state = { ...slot.state };
            const furthest = Math.max(state.coolUntil ?? 0, state.resetRequestsAt ?? 0, state.resetTokensAt ?? 0);
            try {
                await store.set(slot.id, state, cap(Math.max(ttlMs, furthest - at)));
            }
            catch {
                return headroom;
            }
        }
        return headroom;
    }
    return {
        size: entries.length,
        acquire,
        record,
        release(lease) {
            free(lease);
        }
    };
}
