import type { GenerateInput } from '../core/types.js';
import type { ChatProvider, ProviderStreamEvent } from '../providers/types.js';
import type { GroundingOptions } from './types.js';
export type GroundedProviderSource = ChatProvider | ((input: GenerateInput) => ChatProvider);
export declare function createGroundedGenerateStream(provider: GroundedProviderSource, options?: GroundingOptions): (input: GenerateInput) => AsyncIterable<ProviderStreamEvent>;
