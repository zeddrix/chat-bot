import type { ChatContext, LimiterPhase } from '../core/types.js';
export declare const LIMITER_NAME_PATTERN: RegExp;
export declare const MAX_LIMITER_KEY_CHARS = 256;
export declare const MAX_LIMITER_LIMIT = 1000000;
export declare const MAX_LIMITER_WINDOW_MS = 31536000000;
export declare const MIN_LIMITER_SECRET_CHARS = 16;
export type LimiterFailureCategory = 'rpc_error' | 'malformed' | 'timeout' | 'exception' | 'bad_key';
export declare class LimiterUnavailableError extends Error {
    readonly category: LimiterFailureCategory;
    constructor(category: LimiterFailureCategory);
}
export interface LimiterWindowOptions {
    name: string;
    limit: number;
    windowMs: number;
    phase?: LimiterPhase;
    key?(ctx: ChatContext): string;
    now?(): number;
}
export declare function assertLimiterWindow(options: LimiterWindowOptions): void;
export declare function resolveLimiterKey(pipelineKey: string, ctx: ChatContext, own?: (ctx: ChatContext) => string): string;
export declare function hashLimiterKey(secret: string, limiter: string, key: string): Promise<string>;
