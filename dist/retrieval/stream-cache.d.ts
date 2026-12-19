import type { GenerateInput } from '../core/types.js';
import type { ProviderStreamEvent } from '../providers/types.js';
import { type GenerateStreamFunction } from './stream-support.js';
import type { AnswerCacheOptions } from './types.js';
export declare function withAnswerCacheStream(generateStream: GenerateStreamFunction, options: AnswerCacheOptions): (input: GenerateInput) => AsyncIterableIterator<ProviderStreamEvent>;
