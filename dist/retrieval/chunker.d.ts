import type { Chunk, ChunkOptions, KnowledgeDocument } from './types.js';
export declare function chunkMarkdown(document: KnowledgeDocument, options?: ChunkOptions): Chunk[];
export declare function chunkDocuments(documents: ReadonlyArray<KnowledgeDocument>, options?: ChunkOptions): Chunk[];
