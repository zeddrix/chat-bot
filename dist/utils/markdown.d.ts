/**
 * Markdown Utilities
 * Safe markdown parsing for chat messages
 */
/**
 * Content segment types for safe rendering
 */
export interface ContentSegment {
    type: 'text' | 'link' | 'bold';
    text: string;
    url?: string;
}
/**
 * Parse markdown (links and bold) into segments for safe rendering
 * Supports: [text](url) for links, **text** for bold
 *
 * This approach avoids using innerHTML and XSS vulnerabilities
 * by parsing into segments that can be rendered safely with Svelte each blocks
 *
 * @param text - The text to parse
 * @returns Array of content segments
 */
export declare function parseMarkdown(text: string): ContentSegment[];
