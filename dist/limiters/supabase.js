import { LimiterUnavailableError, MIN_LIMITER_SECRET_CHARS, assertLimiterWindow, hashLimiterKey, resolveLimiterKey } from './key.js';
export const DEFAULT_LIMITER_TIMEOUT_MS = 3000;
export const MAX_LIMITER_TIMEOUT_MS = 60_000;
export const MAX_CLEANUP_BATCH = 100_000;
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function parseConsume(data, limit) {
    if (!isRecord(data))
        return null;
    const { allowed, remaining, reset_at_ms: resetAt } = data;
    if (typeof allowed !== 'boolean')
        return null;
    if (typeof remaining !== 'number' || !Number.isInteger(remaining))
        return null;
    if (remaining < 0 || remaining > limit)
        return null;
    if (typeof resetAt !== 'number' || !Number.isFinite(resetAt))
        return null;
    const result = { allowed, remaining, resetAt };
    return result;
}
function raceTimeout(work, timeoutMs) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new LimiterUnavailableError('timeout')), timeoutMs);
        Promise.resolve(work).then((value) => {
            clearTimeout(timer);
            resolve(value);
        }, () => {
            clearTimeout(timer);
            reject(new LimiterUnavailableError('exception'));
        });
    });
}
export function createSupabaseLimiter(options) {
    assertLimiterWindow(options);
    const { name, limit, windowMs, phase, key: ownKey, client, secret, onError } = options;
    const failure = options.failure ?? 'closed';
    const timeoutMs = options.timeoutMs ?? DEFAULT_LIMITER_TIMEOUT_MS;
    if (typeof client !== 'object' || client === null || typeof client.rpc !== 'function') {
        throw new TypeError('limiter client must have an rpc function');
    }
    if (typeof secret !== 'string' || secret.length < MIN_LIMITER_SECRET_CHARS) {
        throw new TypeError('limiter secret must be a string of at least 16 characters');
    }
    if (failure !== 'closed' && failure !== 'open') {
        throw new TypeError('limiter failure must be closed or open');
    }
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_LIMITER_TIMEOUT_MS) {
        throw new TypeError('limiter timeoutMs must be an integer from 1 to 60000');
    }
    if (onError !== undefined && typeof onError !== 'function') {
        throw new TypeError('limiter onError must be a function');
    }
    const clock = options.now;
    function report(category) {
        if (!onError)
            return;
        try {
            onError({ limiter: name, category });
        }
        catch {
            return;
        }
    }
    function fail(category) {
        report(category);
        if (failure === 'open' && category !== 'bad_key')
            return { allowed: true };
        throw new LimiterUnavailableError(category);
    }
    async function call(fn, args) {
        const work = Promise.resolve().then(() => client.rpc(fn, args));
        return raceTimeout(work, timeoutMs);
    }
    async function consume(pipelineKey, ctx) {
        let resolved;
        try {
            resolved = resolveLimiterKey(pipelineKey, ctx, ownKey);
        }
        catch {
            return fail('bad_key');
        }
        let response;
        try {
            const keyHash = await hashLimiterKey(secret, name, resolved);
            const args = {
                p_limiter: name,
                p_key_hash: keyHash,
                p_window_ms: windowMs,
                p_max: limit
            };
            if (clock)
                args.p_now = new Date(clock()).toISOString();
            response = await call('consume_rate_limit', args);
        }
        catch (error) {
            return fail(error instanceof LimiterUnavailableError ? error.category : 'exception');
        }
        if (!isRecord(response) || (response.error !== null && response.error !== undefined)) {
            return fail('rpc_error');
        }
        const parsed = parseConsume(response.data, limit);
        return parsed ?? fail('malformed');
    }
    async function cleanup(batch = 1000) {
        if (!Number.isInteger(batch) || batch < 1 || batch > MAX_CLEANUP_BATCH) {
            throw new TypeError('cleanup batch must be an integer from 1 to 100000');
        }
        let response;
        try {
            response = await call('cleanup_rate_limits', { p_batch: batch });
        }
        catch (error) {
            throw new LimiterUnavailableError(error instanceof LimiterUnavailableError ? error.category : 'exception');
        }
        if (!isRecord(response) || (response.error !== null && response.error !== undefined)) {
            throw new LimiterUnavailableError('rpc_error');
        }
        const deleted = response.data;
        if (typeof deleted !== 'number' || !Number.isInteger(deleted) || deleted < 0) {
            throw new LimiterUnavailableError('malformed');
        }
        return deleted;
    }
    const limiter = {
        name,
        ...(phase !== undefined ? { phase } : {}),
        consume,
        cleanup
    };
    return limiter;
}
