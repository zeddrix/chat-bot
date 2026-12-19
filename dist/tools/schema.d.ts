import type { ToolArgumentsResult, ToolObjectSchema } from './types.js';
export declare function validateToolSchema(schema: unknown): ToolObjectSchema;
export declare function validateToolArguments(schema: ToolObjectSchema, value: unknown): ToolArgumentsResult;
