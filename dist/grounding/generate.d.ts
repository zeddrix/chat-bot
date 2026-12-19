import type { GenerateInput, GenerateResult } from '../core/types.js';
import type { ChatProvider } from '../providers/types.js';
import type { GroundingOptions } from './types.js';
export declare function createGroundedGenerate(provider: ChatProvider, options?: GroundingOptions): (input: GenerateInput) => Promise<GenerateResult>;
