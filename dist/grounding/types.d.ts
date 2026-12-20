import type { ChatSource, RetrievedDocument } from '../core/types.js';
export interface GroundingEvent {
    kind: 'filtered' | 'error';
    leakedLines: number;
    delimiterTags: number;
    unknownCitations: number;
    blockedMatches: number;
    truncated: boolean;
}
export interface GroundingOptions {
    assistantName?: string;
    appDescription?: string;
    toneLines?: ReadonlyArray<string>;
    languagePolicy?: string;
    unknownText?: string;
    escalationText?: string;
    escalationUrl?: string;
    maxDocuments?: number;
    maxDocumentChars?: number;
    maxContextChars?: number;
    maxTokens?: number;
    blockedPatterns?: ReadonlyArray<string | RegExp>;
    maxAnswerChars?: number;
    toolResultsAreSources?: boolean;
    onEvent?(event: GroundingEvent): void | Promise<void>;
}
export interface GroundedDocument {
    marker: number;
    text: string;
    title?: string;
    source: ChatSource;
}
export interface GroundedPromptInput {
    documents: ReadonlyArray<RetrievedDocument>;
    userMessage: string;
}
export interface GroundedPrompt {
    system: string;
    userContent: string;
    sources: ChatSource[];
}
