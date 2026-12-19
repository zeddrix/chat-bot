export const LIMITER_NAME_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,63}$/;
export const MAX_LIMITER_KEY_CHARS = 256;
export const MAX_LIMITER_LIMIT = 1_000_000;
export const MAX_LIMITER_WINDOW_MS = 31_536_000_000;
export const MIN_LIMITER_SECRET_CHARS = 16;
export class LimiterUnavailableError extends Error {
    category;
    constructor(category) {
        super('rate limiter unavailable');
        this.name = 'LimiterUnavailableError';
        this.category = category;
    }
}
const encoder = new TextEncoder();
export function assertLimiterWindow(options) {
    const { name, limit, windowMs, phase, key, now } = options;
    if (typeof name !== 'string' || !LIMITER_NAME_PATTERN.test(name)) {
        throw new TypeError('limiter name must match /^[a-z0-9][a-z0-9._:-]{0,63}$/');
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMITER_LIMIT) {
        throw new TypeError('limiter limit must be an integer from 1 to 1000000');
    }
    if (!Number.isInteger(windowMs) || windowMs < 1 || windowMs > MAX_LIMITER_WINDOW_MS) {
        throw new TypeError('limiter windowMs must be an integer from 1 to 31536000000');
    }
    if (phase !== undefined && phase !== 'beforeHumanCheck' && phase !== 'afterHumanCheck') {
        throw new TypeError('limiter phase must be beforeHumanCheck or afterHumanCheck');
    }
    if (key !== undefined && typeof key !== 'function') {
        throw new TypeError('limiter key must be a function');
    }
    if (now !== undefined && typeof now !== 'function') {
        throw new TypeError('limiter now must be a function');
    }
}
export function resolveLimiterKey(pipelineKey, ctx, own) {
    let value = pipelineKey;
    if (own) {
        try {
            value = own(ctx);
        }
        catch {
            throw new LimiterUnavailableError('bad_key');
        }
    }
    if (typeof value !== 'string' || value.length < 1 || value.length > MAX_LIMITER_KEY_CHARS) {
        throw new LimiterUnavailableError('bad_key');
    }
    return value;
}
export async function hashLimiterKey(secret, limiter, key) {
    const imported = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const signature = await crypto.subtle.sign('HMAC', imported, encoder.encode(JSON.stringify([limiter, key])));
    const hex = Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, '0')).join('');
    return hex;
}
