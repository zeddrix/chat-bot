import { LimiterUnavailableError, assertLimiterWindow, resolveLimiterKey } from './key.js';
export const DEFAULT_MEMORY_LIMITER_MAX_KEYS = 10_000;
export function createMemoryLimiter(options) {
    assertLimiterWindow(options);
    const maxKeys = options.maxKeys ?? DEFAULT_MEMORY_LIMITER_MAX_KEYS;
    const onFull = options.onFull ?? 'evict-oldest';
    if (!Number.isInteger(maxKeys) || maxKeys < 1 || maxKeys > 1_000_000) {
        throw new TypeError('limiter maxKeys must be an integer from 1 to 1000000');
    }
    if (onFull !== 'evict-oldest' && onFull !== 'deny') {
        throw new TypeError('limiter onFull must be evict-oldest or deny');
    }
    const { name, limit, windowMs, phase, key: ownKey } = options;
    const clock = options.now ?? Date.now;
    const entries = new Map();
    function readClock() {
        let value;
        try {
            value = clock();
        }
        catch {
            throw new LimiterUnavailableError('exception');
        }
        if (typeof value !== 'number' || !Number.isFinite(value)) {
            throw new LimiterUnavailableError('exception');
        }
        return value;
    }
    function sweep(at) {
        for (const [key, entry] of entries) {
            if (entry.resetAt > at)
                break;
            entries.delete(key);
        }
    }
    function oldest() {
        const first = entries.entries().next();
        return first.done ? undefined : first.value;
    }
    function outcome(entry) {
        const result = {
            allowed: entry.count <= limit,
            remaining: Math.max(limit - entry.count, 0),
            resetAt: entry.resetAt
        };
        return result;
    }
    function consume(pipelineKey, ctx) {
        const key = resolveLimiterKey(pipelineKey, ctx, ownKey);
        const at = readClock();
        const current = entries.get(key);
        if (current && current.resetAt > at) {
            current.count = Math.min(current.count + 1, limit + 1);
            return outcome(current);
        }
        if (current)
            entries.delete(key);
        if (entries.size >= maxKeys) {
            sweep(at);
            const first = oldest();
            if (first && entries.size >= maxKeys) {
                if (onFull === 'deny')
                    return { allowed: false, remaining: 0, resetAt: first[1].resetAt };
                entries.delete(first[0]);
            }
        }
        const fresh = { count: 1, resetAt: at + windowMs };
        entries.set(key, fresh);
        return outcome(fresh);
    }
    const limiter = {
        name,
        ...(phase !== undefined ? { phase } : {}),
        consume,
        size: () => entries.size,
        clear: () => entries.clear()
    };
    return limiter;
}
