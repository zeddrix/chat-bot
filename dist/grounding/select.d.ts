import type { RetrievedDocument } from '../core/types.js';
import type { ResolvedGroundingOptions } from './options.js';
import type { GroundedDocument } from './types.js';
export declare function selectWith(documents: ReadonlyArray<RetrievedDocument>, o: ResolvedGroundingOptions): GroundedDocument[];
export declare function renderUserContent(selected: ReadonlyArray<GroundedDocument>, userMessage: string): string;
