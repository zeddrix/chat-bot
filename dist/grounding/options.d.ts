import type { GroundingEvent } from './types.js';
export interface ResolvedGroundingOptions {
    assistantName: string;
    appDescription: string | undefined;
    toneLines: string[];
    languagePolicy: string | undefined;
    unknownText: string;
    escalationText: string | undefined;
    escalationUrl: string | undefined;
    maxDocuments: number;
    maxDocumentChars: number;
    maxContextChars: number;
    maxTokens: number | undefined;
    blocked: RegExp[];
    maxAnswerChars: number;
    toolResultsAreSources: boolean;
    onEvent: ((event: GroundingEvent) => void | Promise<void>) | undefined;
}
export declare function resolveGroundingOptions(options?: unknown): ResolvedGroundingOptions;
