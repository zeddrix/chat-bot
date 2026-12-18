export class ProviderError extends Error {
    code;
    provider;
    constructor(code, provider, details = {}) {
        super(`${provider} provider failed: ${code}`);
        this.name = 'ProviderError';
        this.code = code;
        this.provider = provider;
        if (details.status !== undefined)
            this.status = details.status;
        if (details.retryAfterMs !== undefined)
            this.retryAfterMs = details.retryAfterMs;
        if (details.category !== undefined)
            this.category = details.category;
        if (details.cause !== undefined)
            this.cause = details.cause;
    }
}
