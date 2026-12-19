import type { ChatStreamEvent } from '../core/types.js';
export type SseEventName = 'meta' | 'delta' | 'tool' | 'sources' | 'done' | 'error';
export interface SseTimers {
    setInterval(handler: () => void, ms: number): unknown;
    clearInterval(handle: unknown): void;
}
export interface SvelteKitSseOptions {
    heartbeatMs?: number;
    timers?: SseTimers;
}
export interface SseFrame {
    name: SseEventName;
    data: unknown;
    last: boolean;
}
export interface SseStreamOptions extends SvelteKitSseOptions {
    first: ChatStreamEvent;
    iterator: AsyncIterator<ChatStreamEvent>;
    wire(event: ChatStreamEvent): SseFrame | undefined;
    unavailable: SseFrame;
    signal?: AbortSignal;
}
export declare const DEFAULT_SSE_HEARTBEAT_MS = 15000;
export declare const MAX_SSE_HEARTBEAT_MS = 2147483647;
export declare const SSE_HEARTBEAT_FRAME = ": keep-alive\n\n";
export declare const SSE_RESPONSE_HEADERS: Record<string, string>;
export declare function acceptsEventStream(request: unknown): boolean;
export declare function encodeSseEvent(name: SseEventName, data: unknown): string;
export declare function createSseStream(options: SseStreamOptions): ReadableStream<Uint8Array>;
