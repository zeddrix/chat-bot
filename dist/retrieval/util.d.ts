import type { KnowledgeDocument } from './types.js';
export declare function codePointLength(text: string): number;
export declare function takeCodePoints(text: string, count: number): string;
export declare function takeLastCodePoints(text: string, count: number): string;
export declare function sha256Hex(text: string): Promise<string>;
export declare function canonicalJson(value: unknown): string;
export declare function throwIfAborted(signal: AbortSignal | undefined): void;
export declare function isRecord(value: unknown): value is Record<string, unknown>;
export declare function assertKnowledgeDocument(document: unknown): KnowledgeDocument;
