import type { ChatPipelineConfig } from '../core/types.js';
import type { GroundingOptions } from './types.js';
export declare function createGroundedOutputFilter(options?: GroundingOptions): NonNullable<ChatPipelineConfig['filterOutput']>;
