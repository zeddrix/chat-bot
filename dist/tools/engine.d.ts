import type { ChatContext } from '../core/types.js';
import { ProviderError } from '../providers/errors.js';
import type { ChatProvider, ProviderRequest, ProviderResult, ProviderToolCall, ProviderToolResult } from '../providers/types.js';
import { type ToolRegistry } from './registry.js';
import type { ToolEvent } from './types.js';
export interface ResolvedToolOptions {
    maxSteps: number;
    maxToolCalls: number;
    maxArgumentChars: number;
    ctx: ChatContext | undefined;
    onEvent: ((event: ToolEvent) => void | Promise<void>) | undefined;
    now: () => number;
}
export declare function resolveToolOptions(options?: unknown): ResolvedToolOptions;
export interface ToolCallOutcome {
    echoed: ProviderToolCall;
    result: ProviderToolResult;
    name: string;
    ok: boolean;
}
export interface ToolSession {
    readonly signal: AbortSignal | undefined;
    readonly maxSteps: number;
    aborted(): ProviderError;
    emit(event: ToolEvent): void;
    now(): number;
    stepRequest(final: boolean): ProviderRequest;
    addUsage(inputTokens: unknown, outputTokens: unknown): void;
    totals(): {
        inputTokens?: number;
        outputTokens?: number;
    };
    readCalls(value: unknown): ProviderToolCall[];
    runCall(step: number, index: number, call: ProviderToolCall): Promise<ToolCallOutcome>;
    commit(text: string, calls: ProviderToolCall[], results: ProviderToolResult[]): void;
}
export declare function createToolSession(provider: ChatProvider, request: ProviderRequest, registry: ToolRegistry, o: ResolvedToolOptions): ToolSession;
export declare function executeToolLoop(provider: ChatProvider, request: ProviderRequest, registry: ToolRegistry, o: ResolvedToolOptions): Promise<ProviderResult>;
