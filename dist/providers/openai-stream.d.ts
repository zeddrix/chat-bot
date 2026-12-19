import type { ProviderToolCall } from './types.js';
export interface OpenAIStreamReaderOptions {
    withTools: boolean;
    maxOutputChars: number;
}
export interface OpenAIStreamStep {
    text: string;
    parsed: boolean;
    done: boolean;
    failed: boolean;
    overLimit: boolean;
}
export interface OpenAIStreamSummary {
    toolCalls: ProviderToolCall[];
    inputTokens?: number;
    outputTokens?: number;
    outputChars: number;
    malformed: number;
    finished: boolean;
}
export interface OpenAIStreamReader {
    readonly malformed: number;
    push(data: string): OpenAIStreamStep;
    summary(): OpenAIStreamSummary;
}
export declare function createOpenAIStreamReader(options: OpenAIStreamReaderOptions): OpenAIStreamReader;
