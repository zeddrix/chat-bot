import type { ChatContext, Limiter, LimiterResult } from '../core/types.js';
import { type LimiterFailureCategory, type LimiterWindowOptions } from './key.js';
export declare const DEFAULT_LIMITER_TIMEOUT_MS = 3000;
export declare const MAX_LIMITER_TIMEOUT_MS = 60000;
export declare const MAX_CLEANUP_BATCH = 100000;
export type LimiterFailureMode = 'closed' | 'open';
export interface RpcResponse {
    data: unknown;
    error: unknown;
}
export interface RpcClient {
    rpc(fn: string, args: Record<string, unknown>): PromiseLike<RpcResponse>;
}
export interface LimiterErrorInfo {
    limiter: string;
    category: LimiterFailureCategory;
}
export interface SupabaseLimiterOptions extends LimiterWindowOptions {
    client: RpcClient;
    secret: string;
    failure?: LimiterFailureMode;
    timeoutMs?: number;
    onError?(info: LimiterErrorInfo): void;
}
export interface SupabaseLimiter extends Limiter {
    consume(key: string, ctx: ChatContext): Promise<LimiterResult>;
    cleanup(batch?: number): Promise<number>;
}
export declare function createSupabaseLimiter(options: SupabaseLimiterOptions): SupabaseLimiter;
