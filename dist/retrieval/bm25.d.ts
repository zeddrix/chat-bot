import type { Bm25Options, Bm25Retriever, Chunk, TokenizeOptions } from './types.js';
export declare const DEFAULT_BM25_K1 = 1.2;
export declare const DEFAULT_BM25_B = 0.75;
export declare function tokenize(text: string, options?: TokenizeOptions): string[];
export declare function createBm25Retriever(chunks: ReadonlyArray<Chunk>, options?: Bm25Options): Bm25Retriever;
