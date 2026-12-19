import { cleanText, escapeMarkup, takeCodePoints } from '../grounding/util.js';
export function renderToolResult(name, status, text, truncated) {
    return `<tool_result name="${escapeMarkup(name)}" status="${status}"${truncated ? ' truncated="true"' : ''}>\n${escapeMarkup(cleanText(text))}\n</tool_result>`;
}
export function renderToolError(name, code, issues) {
    return renderToolResult(name, 'error', JSON.stringify({ error: code, ...(issues && issues.length > 0 ? { issues } : {}) }), false);
}
export function capToolText(text, maxChars) {
    const cut = takeCodePoints(text, maxChars);
    return { text: cut, truncated: cut.length < text.length };
}
