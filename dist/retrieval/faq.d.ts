import type { GenerateInput, GenerateResult } from '../core/types.js';
import type { FaqEntry, FaqMatcher, FaqMatcherOptions, FaqShortCircuitOptions, GenerateFunction } from './types.js';
export declare function createFaqMatcher(entries: ReadonlyArray<FaqEntry>, options?: FaqMatcherOptions): FaqMatcher;
export declare function withFaqShortCircuit(generate: GenerateFunction, matcher: FaqMatcher, options?: FaqShortCircuitOptions): (input: GenerateInput) => Promise<GenerateResult>;
