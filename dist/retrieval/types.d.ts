import type { ChatContext, ChatPipelineConfig, ChatTurn, GenerateInput, GenerateResult } from '../core/types.js';
export interface RetrieveOptions {
    limit?: number;
    signal?: AbortSignal;
}
export interface RetrievalHit {
    id: string;
    documentId: string;
    title: string;
    headings: string[];
    text: string;
    score: number;
    url?: string;
}
export interface Retriever {
    name: string;
    retrieve(query: string, options?: RetrieveOptions): Promise<RetrievalHit[]>;
    version?(): string | Promise<string>;
}
export interface KnowledgeDocument {
    id: string;
    title: string;
    content: string;
    url?: string;
}
export interface KnowledgeSource {
    name: string;
    load(signal?: AbortSignal): Promise<KnowledgeDocument[]>;
}
export interface Chunk {
    id: string;
    documentId: string;
    title: string;
    headings: string[];
    text: string;
    url?: string;
}
export interface ChunkOptions {
    maxChunkChars?: number;
    overlapChars?: number;
}
export interface TokenizeOptions {
    stopwords?: Iterable<string>;
    foldDiacritics?: boolean;
}
export interface Bm25FieldBoosts {
    title?: number;
    headings?: number;
    body?: number;
}
export type Bm25SynonymScope = 'both' | 'query';
export interface Bm25Options {
    k1?: number;
    b?: number;
    stopwords?: Iterable<string>;
    synonyms?: Readonly<Record<string, readonly string[]>>;
    synonymScope?: Bm25SynonymScope;
    fieldBoosts?: Bm25FieldBoosts;
    foldDiacritics?: boolean;
    defaultLimit?: number;
    maxLimit?: number;
    maxQueryChars?: number;
}
export interface Bm25Retriever extends Retriever {
    size: number;
    version(): Promise<string>;
}
export interface BudgetOptions {
    maxChars?: number;
    maxChunks?: number;
    maxHitChars?: number;
    ellipsis?: string;
}
export interface BudgetedHits {
    hits: RetrievalHit[];
    usedChars: number;
    dropped: number;
    truncated: boolean;
}
export interface MarkdownSourceOptions {
    title?: string;
    url?: string;
}
export interface MarkdownFilesSourceOptions {
    urlFor?(path: string): string | undefined;
}
export interface LoadKnowledgeOptions {
    chunk?: ChunkOptions;
    signal?: AbortSignal;
}
export interface KnowledgeRetrieverOptions extends LoadKnowledgeOptions {
    bm25?: Bm25Options;
}
export interface AnswerCache {
    get(key: string): string | undefined | Promise<string | undefined>;
    set(key: string, value: string, ttlMs: number): void | Promise<void>;
}
export interface MemoryAnswerCache extends AnswerCache {
    get(key: string): string | undefined;
    set(key: string, value: string, ttlMs: number): void;
    size(): number;
    clear(): void;
}
export interface MemoryAnswerCacheOptions {
    maxEntries?: number;
    now?(): number;
}
export interface CacheLike {
    match(request: Request): Promise<Response | undefined>;
    put(request: Request, response: Response): Promise<void>;
}
export interface CloudflareAnswerCacheOptions {
    cache: CacheLike;
    keyBase?: string;
}
export interface AnswerCacheKeyInput {
    question: string;
    corpusVersion: string;
    configVersion?: string;
    variant?: string;
    namespace?: string;
    maxQuestionChars?: number;
}
export type AnswerCacheEventKind = 'hit' | 'miss' | 'stored' | 'coalesced' | 'bypass' | 'error';
export type AnswerCacheOperation = 'get' | 'set' | 'version';
export interface AnswerCacheEvent {
    kind: AnswerCacheEventKind;
    op?: AnswerCacheOperation;
}
export type GenerateFunction = (input: GenerateInput) => GenerateResult | Promise<GenerateResult>;
export interface AnswerCacheOptions {
    cache: AnswerCache;
    ttlMs: number;
    corpusVersion: string | (() => string | Promise<string>);
    configVersion?: string;
    namespace?: string;
    cacheFollowUps?: boolean;
    maxQuestionChars?: number;
    variant?(input: GenerateInput): string;
    shouldCache?(input: GenerateInput, result: GenerateResult): boolean;
    onEvent?(event: AnswerCacheEvent): void | Promise<void>;
}
export interface FaqEntry {
    id?: string;
    question: string;
    answer: string;
    aliases?: string[];
}
export interface FaqMatch {
    id: string;
    question: string;
    answer: string;
    score: number;
    exact: boolean;
}
export type FaqMatcher = (question: string) => FaqMatch | null;
export interface FaqMatcherOptions {
    threshold?: number;
    maxQuestionChars?: number;
}
export interface FaqEvent {
    kind: 'faq' | 'miss' | 'error';
    id?: string;
    score?: number;
}
export interface FaqShortCircuitOptions {
    onEvent?(event: FaqEvent): void | Promise<void>;
}
export type RetrieveHook = NonNullable<ChatPipelineConfig['retrieve']>;
export interface RetrieveHookOptions {
    limit?: number;
    budget?: BudgetOptions;
    minScore?: number;
    query?(input: {
        query: string;
        history: ChatTurn[];
        ctx: ChatContext;
    }): string;
}
