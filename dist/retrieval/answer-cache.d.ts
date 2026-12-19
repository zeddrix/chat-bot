import type { GenerateInput, GenerateResult } from '../core/types.js';
import type { AnswerCache, AnswerCacheKeyInput, AnswerCacheOptions, CloudflareAnswerCacheOptions, GenerateFunction, MemoryAnswerCache, MemoryAnswerCacheOptions } from './types.js';
export declare function normalizeQuestion(text: string, maxChars?: number): string;
export declare function buildAnswerCacheKey(input: AnswerCacheKeyInput): Promise<string>;
export declare function createMemoryAnswerCache(options?: MemoryAnswerCacheOptions): MemoryAnswerCache;
export declare function createCloudflareAnswerCache(options: CloudflareAnswerCacheOptions): AnswerCache;
export declare function withAnswerCache(generate: GenerateFunction, options: AnswerCacheOptions): (input: GenerateInput) => Promise<GenerateResult>;
