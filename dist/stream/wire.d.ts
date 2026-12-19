import type { AccessDenialReason, ChatSource, SignedTurn } from '../core/types.js';
import type { ClientSseFrame } from './sse-frames.js';
export declare class StreamProtocolError extends Error {
    constructor(message: string);
}
export interface WireMeta {
    type: 'meta';
    sessionToken?: string;
    remaining?: number;
}
export interface WireDelta {
    type: 'delta';
    text: string;
}
export interface WireTool {
    type: 'tool';
    name: string;
    ok: boolean;
    code?: string;
}
export interface WireSources {
    type: 'sources';
    sources: ChatSource[];
}
export interface WireDone {
    type: 'done';
    message: string;
    sources?: ChatSource[];
    remaining?: number;
    sessionToken?: string;
    turns?: SignedTurn[];
}
export interface WireError {
    type: 'error';
    code?: string;
    error?: string;
    status?: number;
    reason?: AccessDenialReason;
    limiter?: string;
    remaining?: number;
    retryAfterMs?: number;
    flagged?: boolean;
    sessionToken?: string;
}
export type StreamWireEvent = WireMeta | WireDelta | WireTool | WireSources | WireDone | WireError;
export declare function readDonePayload(payload: unknown): WireDone | undefined;
export declare function readErrorPayload(payload: unknown, options?: {
    requireCode?: boolean;
}): WireError | undefined;
export declare function parseWireEvent(frame: ClientSseFrame): StreamWireEvent | undefined;
