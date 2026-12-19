import { cleanText, escapeMarkup, takeCodePoints } from '../grounding/util.js';
import type { ToolArgumentIssue, ToolErrorCode } from './types.js';

export function renderToolResult(
	name: string,
	status: 'ok' | 'error',
	text: string,
	truncated: boolean
): string {
	return `<tool_result name="${escapeMarkup(name)}" status="${status}"${truncated ? ' truncated="true"' : ''}>\n${escapeMarkup(cleanText(text))}\n</tool_result>`;
}

export function renderToolError(
	name: string,
	code: ToolErrorCode,
	issues?: ToolArgumentIssue[]
): string {
	return renderToolResult(
		name,
		'error',
		JSON.stringify({ error: code, ...(issues && issues.length > 0 ? { issues } : {}) }),
		false
	);
}

export function capToolText(text: string, maxChars: number): { text: string; truncated: boolean } {
	const cut = takeCodePoints(text, maxChars);
	return { text: cut, truncated: cut.length < text.length };
}
