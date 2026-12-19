import type { ChatContext, Limiter, LimiterResult } from '../core/types.js';
import { type LimiterWindowOptions } from './key.js';
export declare const DEFAULT_MEMORY_LIMITER_MAX_KEYS = 10000;
export type MemoryLimiterOnFull = 'evict-oldest' | 'deny';
export interface MemoryLimiterOptions extends LimiterWindowOptions {
    maxKeys?: number;
    onFull?: MemoryLimiterOnFull;
}
export interface MemoryLimiter extends Limiter {
    consume(key: string, ctx: ChatContext): LimiterResult;
    size(): number;
    clear(): void;
}
export declare function createMemoryLimiter(options: MemoryLimiterOptions): MemoryLimiter;
