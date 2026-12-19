export type SseLimitCode = 'LINE_TOO_LONG' | 'STREAM_TOO_LARGE';
export interface SseMessage {
    data: string;
    event?: string;
    id?: string;
}
export interface SseParserOptions {
    maxLineChars?: number;
    maxStreamBytes?: number;
}
export interface SseParser {
    push(chunk: Uint8Array): SseMessage[];
    end(): SseMessage[];
}
export declare class SseLimitError extends Error {
    readonly code: SseLimitCode;
    constructor(code: SseLimitCode);
}
export declare function createSseParser(options?: SseParserOptions): SseParser;
export declare function parseSse(source: AsyncIterable<Uint8Array>, options?: SseParserOptions): AsyncGenerator<SseMessage, void, undefined>;
