import type { GenerateInput, GenerateResult } from '../core/types.js';
import type { ChatProvider, ProviderGenerateOptions, ProviderStreamEvent } from './types.js';
export declare function generateWithProvider(provider: ChatProvider, options?: ProviderGenerateOptions): (input: GenerateInput) => Promise<GenerateResult>;
export declare function generateWithProviderStream(provider: ChatProvider, options?: ProviderGenerateOptions): (input: GenerateInput) => AsyncIterable<ProviderStreamEvent>;
