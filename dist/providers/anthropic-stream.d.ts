import type { ProviderToolCall } from './types.js';
export interface AnthropicStreamOptions {
    firstByteTimeoutMs?: number;
    idleTimeoutMs?: number;
    maxOutputChars?: number;
}
export interface AnthropicStreamReaderOptions {
    withTools: boolean;
    maxOutputChars: number;
}
export interface AnthropicStreamStep {
    text: string;
    parsed: boolean;
    done: boolean;
    failed: boolean;
    errorType?: string;
    overLimit: boolean;
}
export interface AnthropicStreamSummary {
    toolCalls: ProviderToolCall[];
    inputTokens?: number;
    outputTokens?: number;
    model?: string;
    stopReason?: string;
    refusalCategory?: string;
    stopped: boolean;
    finished: boolean;
    outputChars: number;
    malformed: number;
}
export interface AnthropicStreamReader {
    readonly malformed: number;
    push(event: unknown): AnthropicStreamStep;
    summary(): AnthropicStreamSummary;
}
export declare function createAnthropicStreamReader(options: AnthropicStreamReaderOptions): AnthropicStreamReader;
