import type { ContentSegment } from './markdown.js';
export declare const MAX_PARSE_CHARS = 8000;
export declare function parseMarkdownBounded(text: string, limit?: number): ContentSegment[];
