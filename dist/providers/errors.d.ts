import type { ProviderErrorCode, ProviderErrorDetails } from './types.js';
export declare class ProviderError extends Error {
    readonly code: ProviderErrorCode;
    readonly provider: string;
    readonly status?: number;
    readonly retryAfterMs?: number;
    readonly category?: string;
    constructor(code: ProviderErrorCode, provider: string, details?: ProviderErrorDetails);
}
