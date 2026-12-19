export interface ClientSseFrame {
    event: string;
    data: string;
}
export interface SseFrameParserOptions {
    maxBufferChars?: number;
}
export interface SseFrameParser {
    push(text: string): ClientSseFrame[];
}
export declare function createSseFrameParser(options?: SseFrameParserOptions): SseFrameParser;
