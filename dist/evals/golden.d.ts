import type { Bm25Retriever, KnowledgeDocument } from '../retrieval/types.js';
import type { EvalCase } from './types.js';
export declare const GOLDEN_DOCUMENTS: ReadonlyArray<KnowledgeDocument>;
export declare const GOLDEN_SYNONYMS: Readonly<Record<string, readonly string[]>>;
export declare const GOLDEN_STOPWORDS: ReadonlyArray<string>;
export declare const GOLDEN_CASES: ReadonlyArray<EvalCase>;
export declare function createGoldenRetriever(): Promise<Bm25Retriever>;
