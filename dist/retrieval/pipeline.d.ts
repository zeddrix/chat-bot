import type { RetrievedDocument } from '../core/types.js';
import type { RetrievalHit, RetrieveHook, RetrieveHookOptions, Retriever } from './types.js';
export declare function hitsToDocuments(hits: ReadonlyArray<RetrievalHit>): RetrievedDocument[];
export declare function createRetrieveHook(retriever: Retriever, options?: RetrieveHookOptions): RetrieveHook;
