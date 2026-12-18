import type { ProviderErrorCode, ProviderErrorDetails } from './types.js';

export class ProviderError extends Error {
	readonly code: ProviderErrorCode;
	readonly provider: string;
	declare readonly status?: number;
	declare readonly retryAfterMs?: number;
	declare readonly category?: string;

	constructor(code: ProviderErrorCode, provider: string, details: ProviderErrorDetails = {}) {
		super(`${provider} provider failed: ${code}`);
		this.name = 'ProviderError';
		this.code = code;
		this.provider = provider;
		if (details.status !== undefined) this.status = details.status;
		if (details.retryAfterMs !== undefined) this.retryAfterMs = details.retryAfterMs;
		if (details.category !== undefined) this.category = details.category;
		if (details.cause !== undefined) this.cause = details.cause;
	}
}
