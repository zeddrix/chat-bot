import type { ChatContext } from '../core/types.js';
export interface ToolStringSchema {
    type: 'string';
    description?: string;
    enum?: ReadonlyArray<string>;
    minLength?: number;
    maxLength?: number;
}
export interface ToolNumberSchema {
    type: 'integer' | 'number';
    description?: string;
    minimum?: number;
    maximum?: number;
}
export interface ToolBooleanSchema {
    type: 'boolean';
    description?: string;
}
export interface ToolArraySchema {
    type: 'array';
    description?: string;
    items: ToolSchema;
    minItems?: number;
    maxItems?: number;
}
export interface ToolObjectSchema {
    type: 'object';
    description?: string;
    properties: Record<string, ToolSchema>;
    required?: ReadonlyArray<string>;
    additionalProperties?: false;
}
export type ToolSchema = ToolStringSchema | ToolNumberSchema | ToolBooleanSchema | ToolArraySchema | ToolObjectSchema;
export interface ToolContext {
    ctx: ChatContext;
    signal: AbortSignal;
}
export interface ChatTool {
    name: string;
    description: string;
    readOnly: true;
    inputSchema: ToolObjectSchema;
    execute(args: Record<string, unknown>, context: ToolContext): unknown | Promise<unknown>;
    timeoutMs?: number;
    maxResultChars?: number;
}
export type ToolErrorCode = 'UNKNOWN_TOOL' | 'INVALID_ARGUMENTS' | 'DUPLICATE_CALL' | 'TOOL_LIMIT' | 'TIMEOUT' | 'FAILED' | 'INVALID_RESULT';
export type ToolIssueReason = 'type' | 'required' | 'unexpected' | 'forbidden' | 'enum' | 'range' | 'length' | 'items';
export interface ToolArgumentIssue {
    path: string;
    reason: ToolIssueReason;
}
export type ToolArgumentsResult = {
    ok: true;
    value: Record<string, unknown>;
} | {
    ok: false;
    issues: ToolArgumentIssue[];
};
export interface BoundedJsonLimits {
    maxChars: number;
    maxDepth: number;
}
export type BoundedJsonResult = {
    ok: true;
    value: unknown;
} | {
    ok: false;
    reason: 'size' | 'depth' | 'syntax';
};
export interface ToolEvent {
    kind: 'step' | 'tool';
    step: number;
    durationMs: number;
    calls?: number;
    final?: boolean;
    tool?: string;
    ok?: boolean;
    code?: ToolErrorCode;
}
export interface ToolLoopOptions {
    maxSteps?: number;
    maxToolCalls?: number;
    maxArgumentChars?: number;
    ctx?: ChatContext;
    onEvent?(event: ToolEvent): void | Promise<void>;
    now?(): number;
}
