import type { ToolArgumentIssue, ToolErrorCode } from './types.js';
export declare function renderToolResult(name: string, status: 'ok' | 'error', text: string, truncated: boolean): string;
export declare function renderToolError(name: string, code: ToolErrorCode, issues?: ToolArgumentIssue[]): string;
export declare function capToolText(text: string, maxChars: number): {
    text: string;
    truncated: boolean;
};
