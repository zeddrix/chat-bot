import type { ProviderStreamEvent } from '../providers/types.js';
import type { InjectionDetectionResult } from '../types/index.js';
export type ChatTurnRole = 'user' | 'assistant';
export interface ChatTurn {
    role: ChatTurnRole;
    content: string;
}
export interface SignedTurn extends ChatTurn {
    seq: number;
    prev: string;
    sig: string;
}
export interface VerifiedHistory {
    turns: ChatTurn[];
    nextSeq: number;
    lastSig: string;
}
export interface ChatSession {
    sessionId: string;
    userId: string | null;
    expiresAt: number;
}
export interface SignedHistoryOptions {
    maxTurns?: number;
    purpose?: string;
    maxUserChars?: number;
    maxAssistantChars?: number;
}
export interface SignedHistory {
    sign(turn: ChatTurn, seq: number, prev?: string): Promise<SignedTurn>;
    verify(history: unknown): Promise<VerifiedHistory>;
}
export type ChatErrorCode = 'INVALID_BODY' | 'INVALID_MESSAGE' | 'EMPTY_MESSAGE' | 'MESSAGE_TOO_LONG' | 'INVALID_HISTORY' | 'ACCESS_DENIED' | 'HUMAN_CHECK_REQUIRED' | 'HUMAN_CHECK_FAILED' | 'RATE_LIMITED' | 'BUDGET_EXHAUSTED' | 'FLAGGED' | 'CHAT_UNAVAILABLE';
export type AccessDenialReason = 'unconfirmed' | 'banned' | 'cooldown' | 'warmup' | 'guest' | 'forbidden' | 'custom';
export type AccessDecision = {
    allow: true;
} | {
    allow: false;
    reason: AccessDenialReason;
    retryAfterMs?: number;
    detail?: string;
};
export interface ChatContext {
    userId: string | null;
    clientId?: string | null;
    locals?: unknown;
}
export interface ChatPipelineRequest {
    body: unknown;
    signal?: AbortSignal;
}
export type LimiterPhase = 'beforeHumanCheck' | 'afterHumanCheck';
export interface LimiterResult {
    allowed: boolean;
    remaining?: number;
    resetAt?: number;
}
export interface Limiter {
    name: string;
    phase?: LimiterPhase;
    consume(key: string, ctx: ChatContext): LimiterResult | Promise<LimiterResult>;
}
export interface ChatUsage {
    requests: number;
    inputTokens?: number;
    outputTokens?: number;
}
export interface BudgetConsumeResult {
    usedBefore: number;
    usedAfter: number;
    limit: number;
}
export interface ChatBudget {
    isExhausted(ctx: ChatContext): boolean | Promise<boolean>;
    consume(usage: ChatUsage, ctx: ChatContext): BudgetConsumeResult | Promise<BudgetConsumeResult>;
}
export type ChatPipelineStage = 'parse' | 'history' | 'access' | 'human' | 'limit' | 'budget' | 'moderation' | 'retrieve' | 'generate' | 'output' | 'finalize';
export interface FlagInfo {
    source: 'message' | 'history' | 'moderation';
    rule?: string;
    category?: string;
}
export interface FlagCooldown {
    cooldown: true;
    retryAfterMs?: number;
}
export interface ModerationResult {
    flagged: boolean;
    category?: string;
}
export interface RetrievedDocument {
    id: string;
    content: string;
    title?: string;
    url?: string;
    score?: number;
}
export interface ChatSource {
    marker: number;
    id: string;
    title: string;
    url?: string;
    score?: number;
}
export interface GenerateToolEvent {
    kind: string;
    tool?: string;
    ok?: boolean;
    code?: string;
}
export interface GenerateInput {
    messages: ChatTurn[];
    userMessage: string;
    history: ChatTurn[];
    documents: RetrievedDocument[];
    ctx: ChatContext;
    signal?: AbortSignal;
    onToolEvent?(event: GenerateToolEvent): void;
}
export interface GenerateResult {
    text: string;
    inputTokens?: number;
    outputTokens?: number;
    requests?: number;
}
export type ChatEventKind = 'completed' | 'rejected' | 'flagged' | 'suspicious' | 'budget' | 'unavailable';
export interface ChatEvent {
    kind: ChatEventKind;
    code?: ChatErrorCode;
    stage?: ChatPipelineStage;
    reason?: AccessDenialReason;
    limiter?: string;
    source?: FlagInfo['source'];
    rule?: string;
    category?: string;
    threshold?: 80 | 100;
    used?: number;
    limit?: number;
    counts: {
        messageChars: number;
        historyTurns: number;
        droppedTurns: number;
        documents: number;
        replyChars: number;
    };
    durationMs: number;
    timings: Partial<Record<ChatPipelineStage, number>>;
    userId: string | null;
    sessionId: string | null;
    content?: {
        message: string;
        reply?: string;
    };
}
export interface ChatSessionConfig {
    secret: string;
    ttlMs?: number;
    purpose?: string;
    maxAssistantChars?: number;
}
export interface ChatPipelineConfig {
    generate(input: GenerateInput): GenerateResult | Promise<GenerateResult>;
    generateStream?(input: GenerateInput): AsyncIterable<ProviderStreamEvent> | Promise<AsyncIterable<ProviderStreamEvent>>;
    maxMessageChars?: number;
    history?: {
        maxTurns?: number;
        maxTurnChars?: number;
    };
    session?: ChatSessionConfig;
    checkAccess?(ctx: ChatContext): AccessDecision | Promise<AccessDecision>;
    verifyHuman?(input: {
        proof: unknown;
        ctx: ChatContext;
    }): boolean | Promise<boolean>;
    limiters?: Limiter[];
    limitKey?(ctx: ChatContext): string;
    budget?: ChatBudget;
    detectInjection?(text: string): InjectionDetectionResult;
    moderate?(input: {
        message: string;
        ctx: ChatContext;
    }): ModerationResult | Promise<ModerationResult>;
    onFlagged?(flag: FlagInfo, ctx: ChatContext): void | FlagCooldown | Promise<void | FlagCooldown>;
    retrieve?(input: {
        query: string;
        history: ChatTurn[];
        ctx: ChatContext;
        signal?: AbortSignal;
    }): RetrievedDocument[] | Promise<RetrievedDocument[]>;
    filterOutput?(input: {
        text: string;
        documents: RetrievedDocument[];
        ctx: ChatContext;
        partial?: boolean;
    }): string | Promise<string>;
    streamHoldBack?(input: {
        text: string;
        raw: string;
        documents: RetrievedDocument[];
        ctx: ChatContext;
    }): number | Promise<number>;
    resolveSources?(input: {
        reply: string;
        documents: RetrievedDocument[];
        ctx: ChatContext;
    }): ChatSource[] | Promise<ChatSource[]>;
    onEvent?(event: ChatEvent): void | Promise<void>;
    includeContent?: boolean;
    now?(): number;
}
export interface ChatPipeline {
    handle(request: ChatPipelineRequest, ctx: ChatContext): Promise<ChatPipelineResult>;
    stream(request: ChatPipelineRequest, ctx: ChatContext): AsyncIterableIterator<ChatStreamEvent>;
}
export interface ChatPipelineSuccess {
    ok: true;
    reply: string;
    userMessage: string;
    documents: RetrievedDocument[];
    sources?: ChatSource[];
    remaining?: number;
    sessionToken?: string;
    turns?: SignedTurn[];
}
export interface ChatPipelineFailure {
    ok: false;
    code: ChatErrorCode;
    stage: ChatPipelineStage;
    reason?: AccessDenialReason;
    detail?: string;
    retryAfterMs?: number;
    limiter?: string;
    remaining?: number;
    flag?: FlagInfo;
    sessionToken?: string;
    cause?: unknown;
}
export type ChatPipelineResult = ChatPipelineSuccess | ChatPipelineFailure;
export interface ChatStreamMetaEvent {
    type: 'meta';
    sessionToken?: string;
    remaining?: number;
}
export interface ChatStreamDeltaEvent {
    type: 'delta';
    text: string;
}
export interface ChatStreamToolEvent {
    type: 'tool';
    name: string;
    ok: boolean;
    code?: string;
}
export interface ChatStreamSourcesEvent {
    type: 'sources';
    sources: ChatSource[];
}
export interface ChatStreamDoneEvent extends Omit<ChatPipelineSuccess, 'ok'> {
    type: 'done';
}
export interface ChatStreamErrorEvent extends Omit<ChatPipelineFailure, 'ok'> {
    type: 'error';
}
export type ChatStreamEvent = ChatStreamMetaEvent | ChatStreamDeltaEvent | ChatStreamToolEvent | ChatStreamSourcesEvent | ChatStreamDoneEvent | ChatStreamErrorEvent;
export interface ClientHistoryOptions {
    maxTurns?: number;
    maxTurnChars?: number;
    detectInjection?(text: string): InjectionDetectionResult;
}
export type ClientHistoryResult = {
    ok: true;
    turns: ChatTurn[];
    dropped: number;
} | {
    ok: false;
    code: 'INVALID_HISTORY';
} | {
    ok: false;
    code: 'FLAGGED';
    rule?: string;
};
