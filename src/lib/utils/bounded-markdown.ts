import { parseMarkdown } from './markdown.js';
import type { ContentSegment } from './markdown.js';

export const MAX_PARSE_CHARS = 8000;

export function parseMarkdownBounded(
	text: string,
	limit: number = MAX_PARSE_CHARS
): ContentSegment[] {
	if (text.length <= limit) return parseMarkdown(text);
	const segments = parseMarkdown(text.slice(0, limit));
	const rest = text.slice(limit);
	const last = segments[segments.length - 1];
	if (last !== undefined && last.type === 'text') {
		segments[segments.length - 1] = { type: 'text', text: last.text + rest };
	} else {
		segments.push({ type: 'text', text: rest });
	}
	return segments;
}
