import type { RetrievedDocument } from '../core/types.js';
import type { GroundedDocument, GroundedPrompt, GroundedPromptInput, GroundingOptions } from './types.js';
export declare function buildGroundedSystemPrompt(options?: GroundingOptions): string;
export declare function selectGroundedDocuments(documents: ReadonlyArray<RetrievedDocument>, options?: GroundingOptions): GroundedDocument[];
export declare function buildGroundedPrompt(input: GroundedPromptInput, options?: GroundingOptions): GroundedPrompt;
