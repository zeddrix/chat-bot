import type { ProviderRequest, ProviderTool, ProviderToolRound } from './types.js';
export declare const MAX_WIRE_TOOL_CALLS = 16;
export declare function wireArguments(value: unknown): string;
export declare function readToolRequest(request: ProviderRequest): {
    tools: ProviderTool[];
    rounds: ProviderToolRound[];
} | null | 'invalid';
export declare function parseArgumentsObject(text: string): Record<string, unknown>;
