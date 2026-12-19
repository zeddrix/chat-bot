import { ProviderError } from './errors.js';
import { streamOf } from './stream-fallback.js';
const STOPPING_CODES = new Set(['BAD_REQUEST', 'REFUSED', 'ABORTED']);
function isProvider(value) {
    if (typeof value !== 'object' || value === null)
        return false;
    const candidate = value;
    return (typeof candidate.name === 'string' &&
        candidate.name !== '' &&
        typeof candidate.generate === 'function');
}
export function chainProviders(providers, options = {}) {
    if (!Array.isArray(providers) || providers.length === 0 || !providers.every(isProvider)) {
        throw new TypeError('chainProviders needs a non-empty list of providers');
    }
    const name = options.name ?? 'chain';
    if (typeof name !== 'string' || name === '') {
        throw new TypeError('name must be a non-empty string');
    }
    const members = [...providers];
    async function generate(request) {
        let last;
        let lastReal;
        for (const member of members) {
            if (request.signal?.aborted)
                throw new ProviderError('ABORTED', name);
            try {
                return await member.generate(request);
            }
            catch (error) {
                if (error instanceof ProviderError && STOPPING_CODES.has(error.code))
                    throw error;
                last = error;
                if (!(error instanceof ProviderError && error.code === 'SKIPPED'))
                    lastReal = error;
            }
        }
        const failure = lastReal ?? last;
        if (failure instanceof ProviderError)
            throw failure;
        throw new ProviderError('UNAVAILABLE', name, { cause: failure });
    }
    async function* stream(request) {
        let last;
        let lastReal;
        for (const member of members) {
            if (request.signal?.aborted)
                throw new ProviderError('ABORTED', name);
            let yielded = false;
            try {
                for await (const event of streamOf(member, request)) {
                    yielded = true;
                    yield event;
                }
                return;
            }
            catch (error) {
                if (yielded)
                    throw error;
                if (error instanceof ProviderError && STOPPING_CODES.has(error.code))
                    throw error;
                last = error;
                if (!(error instanceof ProviderError && error.code === 'SKIPPED'))
                    lastReal = error;
            }
        }
        const failure = lastReal ?? last;
        if (failure instanceof ProviderError)
            throw failure;
        throw new ProviderError('UNAVAILABLE', name, { cause: failure });
    }
    return { name, generate, stream };
}
