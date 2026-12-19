import type { ChatPipelineConfig, ChatSource } from '../core/types.js';
import type { GroundingOptions } from './types.js';
export declare function extractCitedSources(text: string, sources: ReadonlyArray<ChatSource>): ChatSource[];
export declare function removeUnknownCitations(text: string, sourceCount: number): string;
export declare function createGroundedSourceResolver(options?: GroundingOptions): NonNullable<ChatPipelineConfig['resolveSources']>;
