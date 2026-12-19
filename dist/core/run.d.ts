import type { ChatContext, ChatPipelineConfig, ChatPipelineFailure, ChatPipelineRequest, ChatPipelineResult, ChatPipelineStage, ChatPipelineSuccess, ChatTurn, GenerateInput, GenerateResult, RetrievedDocument, SignedHistory } from './types.js';
export declare class StageError extends Error {
    readonly stage: ChatPipelineStage;
    readonly hookCause: unknown;
    constructor(stage: ChatPipelineStage, hookCause: unknown);
}
export declare function isPlainObject(value: unknown): value is Record<string, unknown>;
export declare function codePointLength(text: string): number;
export declare function capCodePoints(text: string, cap: number): string;
export declare function readSignal(value: unknown): AbortSignal | undefined;
export declare function abortReason(signal: AbortSignal): unknown;
export declare function raceAbort<T>(work: T | Promise<T>, signal: AbortSignal): Promise<T>;
export declare function malformed(hook: string): never;
export declare function checkGenerated(value: unknown): GenerateResult;
export declare function modelRequests(value: unknown): number;
export interface RunSettings {
    config: ChatPipelineConfig;
    maxMessageChars: number;
    maxTurns: number;
    maxTurnChars: number;
    now(): number;
    sessionCap: number | undefined;
}
export declare function createRunSettings(config: ChatPipelineConfig, maxMessageChars: number): RunSettings;
export interface PreparedRequest {
    ok: true;
    userMessage: string;
    history: ChatTurn[];
    documents: RetrievedDocument[];
    messages: ChatTurn[];
    signer: SignedHistory | null;
    nextSeq: number;
    lastSig: string;
}
export interface Run {
    gates(): Promise<PreparedRequest | ChatPipelineFailure>;
    stage<T>(name: ChatPipelineStage, run: () => T | Promise<T>): Promise<T>;
    generateInput(prepared: PreparedRequest): GenerateInput;
    filterPartial(prepared: PreparedRequest, text: string): Promise<string>;
    finish(prepared: PreparedRequest, generated: GenerateResult): Promise<ChatPipelineSuccess>;
    fail(error: unknown): Promise<ChatPipelineFailure>;
    sessionToken(): string | undefined;
    remaining(): number | undefined;
}
export declare function createRun(settings: RunSettings, request: ChatPipelineRequest, ctx: ChatContext, signalOverride?: AbortSignal): Run;
export declare function handleRequest(settings: RunSettings, request: ChatPipelineRequest, ctx: ChatContext): Promise<ChatPipelineResult>;
