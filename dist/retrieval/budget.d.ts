import type { BudgetOptions, BudgetedHits, RetrievalHit } from './types.js';
export declare const DEFAULT_CONTEXT_MAX_CHARS = 12000;
export declare const DEFAULT_CONTEXT_MAX_CHUNKS = 8;
export declare function fitHitsToBudget(hits: ReadonlyArray<RetrievalHit>, options?: BudgetOptions): BudgetedHits;
