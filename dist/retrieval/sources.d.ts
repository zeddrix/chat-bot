import type { Bm25Retriever, Chunk, KnowledgeDocument, KnowledgeRetrieverOptions, KnowledgeSource, LoadKnowledgeOptions, MarkdownFilesSourceOptions, MarkdownSourceOptions } from './types.js';
export declare function memorySource(documents: ReadonlyArray<KnowledgeDocument>): KnowledgeSource;
export declare function markdownSource(id: string, markdown: string, options?: MarkdownSourceOptions): KnowledgeSource;
export declare function markdownFilesSource(files: Readonly<Record<string, string>> | ReadonlyMap<string, string>, options?: MarkdownFilesSourceOptions): KnowledgeSource;
export declare function loadKnowledgeChunks(source: KnowledgeSource, options?: LoadKnowledgeOptions): Promise<Chunk[]>;
export declare function createKnowledgeRetriever(source: KnowledgeSource, options?: KnowledgeRetrieverOptions): Promise<Bm25Retriever>;
