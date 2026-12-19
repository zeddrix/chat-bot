import type { ProviderTool } from '../providers/types.js';
import type { ToolContext, ToolObjectSchema } from './types.js';
export declare const TOOL_NAME: RegExp;
export interface CompiledTool {
    name: string;
    schema: ToolObjectSchema;
    timeoutMs: number;
    maxResultChars: number;
    run(args: Record<string, unknown>, context: ToolContext): unknown;
}
export interface ToolRegistry {
    tools: ReadonlyMap<string, CompiledTool>;
    wire: ReadonlyArray<ProviderTool>;
}
export declare function compileTools(tools: unknown): ToolRegistry;
