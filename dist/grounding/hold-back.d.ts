import type { ChatPipelineConfig } from '../core/types.js';
import type { GroundingOptions } from './types.js';
export declare function createGroundedStreamHoldBack(options?: GroundingOptions): NonNullable<ChatPipelineConfig['streamHoldBack']>;
