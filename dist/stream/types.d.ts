import type { Readable } from 'svelte/store';
import type { AccessDenialReason, ChatErrorCode, ChatSource } from '../core/types.js';
import type { ChatMessage } from '../types/index.js';
export type StreamChatErrorCode = ChatErrorCode | 'SEND_FAILED' | 'STREAM_INTERRUPTED';
export type StreamChatGateKind = 'human-check' | 'access' | 'rate-limit' | 'budget' | 'flagged' | 'unavailable' | 'invalid';
export type StreamChatPhase = 'idle' | 'connecting' | 'streaming';
export interface StreamChatTool {
    name: string;
    ok: boolean;
    code?: string;
}
export interface StreamChatMessage extends ChatMessage {
    streaming?: boolean;
    sources?: ChatSource[];
    tools?: StreamChatTool[];
}
export interface StreamChatError {
    code: StreamChatErrorCode;
    message: string;
    status?: number;
    reason?: AccessDenialReason;
    limiter?: string;
    retryAfterMs?: number;
    retryAt?: number;
    flagged?: boolean;
}
export interface StreamChatGate {
    kind: StreamChatGateKind;
    code: ChatErrorCode;
    failed: boolean;
    reason?: AccessDenialReason;
    limiter?: string;
    retryAfterMs?: number;
    retryAt?: number;
}
export interface StreamChatState {
    isOpen: boolean;
    messages: StreamChatMessage[];
    phase: StreamChatPhase;
    isLoading: boolean;
    error: StreamChatError | null;
    gate: StreamChatGate | null;
    remaining: number | null;
    announcement: string;
    canRetry: boolean;
    hasSession: boolean;
}
export interface StreamChatConfig {
    apiEndpoint: string;
    fetch?: typeof fetch;
    headers?: Record<string, string>;
    now?: () => number;
    createId?: () => string;
    maxHistoryMessages?: number;
    maxSignedTurns?: number;
    errorMessages?: Partial<Record<StreamChatErrorCode, string>>;
}
export interface StreamChatActions {
    open(): void;
    close(): void;
    toggle(): void;
    sendMessage(content: string): Promise<void>;
    retry(): Promise<void>;
    submitHumanProof(proof: unknown): Promise<void>;
    cancel(): void;
    clearMessages(): void;
    clearError(): void;
    destroy(): void;
}
export type StreamChatStore = Readable<StreamChatState> & StreamChatActions;
export interface StreamChatLabels {
    open: string;
    close: string;
    title: string;
    welcome: string;
    messages: string;
    input: string;
    placeholder: string;
    send: string;
    stop: string;
    retry: string;
    loading: string;
    sources: string;
    tools: string;
    toolDone: string;
    toolFailed: string;
    humanCheck: string;
    remaining(count: number): string;
}
