import type { GenerateInput } from '../core/types.js';
import type { ProviderStreamEvent } from '../providers/types.js';
import type { FaqMatcher, FaqShortCircuitOptions } from './types.js';
import { type GenerateStreamFunction } from './stream-support.js';
export declare function withFaqShortCircuitStream(generateStream: GenerateStreamFunction, matcher: FaqMatcher, options?: FaqShortCircuitOptions): (input: GenerateInput) => AsyncIterableIterator<ProviderStreamEvent>;
