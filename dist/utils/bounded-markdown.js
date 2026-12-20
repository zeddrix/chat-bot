import { parseMarkdown } from './markdown.js';
export const MAX_PARSE_CHARS = 8000;
export function parseMarkdownBounded(text, limit = MAX_PARSE_CHARS) {
    if (text.length <= limit)
        return parseMarkdown(text);
    const segments = parseMarkdown(text.slice(0, limit));
    const rest = text.slice(limit);
    const last = segments[segments.length - 1];
    if (last !== undefined && last.type === 'text') {
        segments[segments.length - 1] = { type: 'text', text: last.text + rest };
    }
    else {
        segments.push({ type: 'text', text: rest });
    }
    return segments;
}
