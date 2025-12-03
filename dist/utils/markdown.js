/**
 * Markdown Utilities
 * Safe markdown parsing for chat messages
 */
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
export function parseMarkdown(text) {
    const segments = [];
    // Combined regex: links [text](url) OR bold **text**
    const markdownRegex = /\[([^\]]+)\]\(([^)]+)\)|\*\*([^*]+)\*\*/g;
    let lastIndex = 0;
    let match;
    while ((match = markdownRegex.exec(text)) !== null) {
        // Add text before the match
        if (match.index > lastIndex) {
            segments.push({ type: 'text', text: text.slice(lastIndex, match.index) });
        }
        if (match[1] !== undefined && match[2] !== undefined) {
            // Link match: [text](url)
            const linkText = match[1];
            const url = match[2];
            // Only allow relative paths and https URLs for security
            if (url.startsWith('/') || url.startsWith('https://')) {
                segments.push({ type: 'link', text: linkText, url });
            }
            else {
                // Render as plain text if URL is not safe
                segments.push({ type: 'text', text: linkText });
            }
        }
        else if (match[3] !== undefined) {
            // Bold match: **text**
            segments.push({ type: 'bold', text: match[3] });
        }
        lastIndex = match.index + match[0].length;
    }
    // Add remaining text
    if (lastIndex < text.length) {
        segments.push({ type: 'text', text: text.slice(lastIndex) });
    }
    return segments;
}
