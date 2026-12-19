import type { AnthropicStreamOptions } from './anthropic-stream.js';
import type { ChatContext, GenerateInput } from '../core/types.js';
export interface ProviderTool {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
}
export interface ProviderToolCall {
    id: string;
    name: string;
    arguments: string;
}
export interface ProviderToolResult {
    content: string;
    isError?: boolean;
}
export interface ProviderToolRound {
    text: string;
    calls: ProviderToolCall[];
    results: ProviderToolResult[];
}
export type ProviderToolChoice = 'auto' | 'none';
export interface ProviderRequest {
    messages: Array<{
        role: 'user' | 'assistant';
        content: string;
    }>;
    system?: string;
    maxTokens?: number;
    signal?: AbortSignal;
    tools?: ProviderTool[];
    toolChoice?: ProviderToolChoice;
    toolRounds?: ProviderToolRound[];
}
export interface ProviderResult {
    text: string;
    provider: string;
    model: string;
    keyIndex?: number;
    inputTokens?: number;
    outputTokens?: number;
    toolCalls?: ProviderToolCall[];
    requests?: number;
}
export type ProviderStreamEvent = {
    type: 'delta';
    text: string;
} | {
    type: 'tool_calls';
    calls: ProviderToolCall[];
} | {
    type: 'usage';
    inputTokens?: number;
    outputTokens?: number;
} | {
    type: 'done';
    provider: string;
    model: string;
    keyIndex?: number;
    requests?: number;
};
export interface ChatProvider {
    name: string;
    generate(request: ProviderRequest): Promise<ProviderResult>;
    stream?(request: ProviderRequest): AsyncIterable<ProviderStreamEvent>;
    forContext?(ctx: ChatContext): ChatProvider;
}
export type ProviderErrorCode = 'RATE_LIMITED' | 'TIMEOUT' | 'UNAVAILABLE' | 'BAD_REQUEST' | 'UNAUTHORIZED' | 'REFUSED' | 'ABORTED' | 'SDK_MISSING' | 'SKIPPED';
export type ProviderAttemptOutcome = 'ok' | 'rate_limited' | 'unauthorized' | 'unavailable' | 'bad_request' | 'timeout' | 'aborted' | 'refused';
export type ProviderEventKind = 'attempt' | 'exhausted' | 'skipped';
export type ProviderSkipReason = 'busy' | 'unreachable' | 'slow' | 'invalid';
export type ProviderTimeoutPhase = 'first_byte' | 'first_chunk' | 'idle' | 'total';
export interface ProviderEvent {
    kind: ProviderEventKind;
    provider: string;
    model?: string;
    keyIndex?: number;
    outcome?: ProviderAttemptOutcome;
    status?: number;
    durationMs?: number;
    remainingRequests?: number;
    remainingTokens?: number;
    resetRequestsMs?: number;
    resetTokensMs?: number;
    cooldownMs?: number;
    retryAfterMs?: number;
    category?: string;
    servedBy?: string;
    inputTokens?: number;
    outputTokens?: number;
    reason?: ProviderSkipReason;
    running?: number;
    waiting?: number;
    cached?: boolean;
    phase?: ProviderTimeoutPhase;
    streamed?: boolean;
    malformedChunks?: number;
}
export interface ProviderErrorDetails {
    status?: number;
    retryAfterMs?: number;
    category?: string;
    cause?: unknown;
}
export interface ProviderKey {
    key: string;
    group?: string;
}
export interface KeyState {
    remainingRequests?: number;
    remainingTokens?: number;
    resetRequestsAt?: number;
    resetTokensAt?: number;
    coolUntil?: number;
    observedAt: number;
}
export interface KeyStateStore {
    get(key: string): KeyState | undefined | Promise<KeyState | undefined>;
    set(key: string, state: KeyState, ttlMs: number): void | Promise<void>;
}
export interface KeyringOptions {
    store?: KeyStateStore;
    now?(): number;
    minRemainingRequests?: number;
    minRemainingTokens?: number;
    stateTtlMs?: number;
    defaultCooldownMs?: number;
    invalidKeyCooldownMs?: number;
    maxCooldownMs?: number;
    requireGroups?: boolean;
}
export interface HeadersLike {
    get(name: string): string | null;
}
export interface KeyLease {
    index: number;
    key: string;
    model: string;
    sentAt: number;
}
export type KeyAcquireResult = {
    lease: KeyLease;
} | {
    lease: null;
    retryAfterMs?: number;
};
export interface KeyHeadroom {
    keyIndex: number;
    remainingRequests?: number;
    remainingTokens?: number;
    resetRequestsMs?: number;
    resetTokensMs?: number;
    cooldownMs?: number;
}
export interface Keyring {
    readonly size: number;
    acquire(model: string, exclude?: ReadonlySet<number>): Promise<KeyAcquireResult>;
    record(lease: KeyLease, response: {
        status: number;
        headers?: HeadersLike | null;
    }): Promise<KeyHeadroom>;
    release(lease: KeyLease): void;
}
export interface RateLimitObservation {
    remainingRequests?: number;
    remainingTokens?: number;
    resetRequestsMs?: number;
    resetTokensMs?: number;
    retryAfterMs?: number;
}
export interface OpenAICompatibleOptions {
    name?: string;
    baseUrl?: string;
    keys?: ReadonlyArray<string | ProviderKey>;
    models?: string[];
    temperature?: number;
    maxTokens?: number;
    timeoutMs?: number;
    firstByteTimeoutMs?: number;
    idleTimeoutMs?: number;
    maxOutputChars?: number;
    maxSseLineChars?: number;
    maxStreamBytes?: number;
    maxAttempts?: number;
    headers?: Record<string, string>;
    extraBody?: Record<string, unknown>;
    strictTools?: boolean;
    fetch?: typeof fetch;
    keyring?: KeyringOptions;
    onEvent?(event: ProviderEvent): void | Promise<void>;
    now?(): number;
}
export type AnthropicEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export type AnthropicFallbacks = 'default' | Array<{
    model: string;
}> | null;
export interface AnthropicClientLike {
    beta: {
        messages: {
            create(params: Record<string, unknown>, options?: {
                timeout?: number;
                signal?: AbortSignal;
            }): Promise<unknown>;
        };
    };
}
export interface AnthropicOptions extends AnthropicStreamOptions {
    name?: string;
    apiKey?: string;
    client?: AnthropicClientLike;
    loadSdk?(): Promise<unknown>;
    model?: string;
    maxTokens?: number;
    effort?: AnthropicEffort;
    fallbacks?: AnthropicFallbacks;
    cacheSystem?: boolean;
    tools?: ReadonlyArray<Record<string, unknown>>;
    strictTools?: boolean;
    timeoutMs?: number;
    onEvent?(event: ProviderEvent): void | Promise<void>;
    now?(): number;
}
export interface ProviderGenerateOptions {
    system?: string | ((input: GenerateInput) => string | undefined | Promise<string | undefined>);
    maxTokens?: number;
}
export interface ProviderHealthVerdict {
    ok: boolean;
    reason?: ProviderSkipReason;
    running?: number;
    waiting?: number;
    cached: boolean;
}
export interface ProviderHealth {
    check(signal?: AbortSignal): Promise<ProviderHealthVerdict>;
}
export interface MetricsHealthOptions {
    metricsUrl: string;
    headers?: Record<string, string>;
    fetch?: typeof fetch;
    now?(): number;
    name?: string;
    timeoutMs?: number;
    ttlMs?: number;
    failureTtlMs?: number;
    skipWhenWaiting?: number;
    skipWhenRunning?: number;
    runningMetric?: string;
    waitingMetric?: string;
}
export interface HealthCheckOptions {
    onEvent?(event: ProviderEvent): void | Promise<void>;
    now?(): number;
}
export interface ChainOptions {
    name?: string;
}
