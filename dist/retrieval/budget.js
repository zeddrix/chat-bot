import { codePointLength, takeCodePoints } from './util.js';
export const DEFAULT_CONTEXT_MAX_CHARS = 12000;
export const DEFAULT_CONTEXT_MAX_CHUNKS = 8;
const DEFAULT_ELLIPSIS = '…';
const WHITESPACE = /\s/;
function positiveLimit(value, fallback, name) {
    if (value === undefined)
        return fallback;
    if (value === Number.POSITIVE_INFINITY)
        return value;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
        throw new TypeError(`${name} must be a positive integer`);
    }
    return value;
}
function truncateText(text, room, ellipsis) {
    const keep = room - codePointLength(ellipsis);
    if (keep < 1)
        return null;
    const kept = takeCodePoints(text, keep);
    let cut = kept.length;
    if (!WHITESPACE.test(text.charAt(kept.length))) {
        for (let i = kept.length - 1; i > 0; i -= 1) {
            if (WHITESPACE.test(kept.charAt(i))) {
                cut = i;
                break;
            }
        }
    }
    return `${kept.slice(0, cut).trimEnd()}${ellipsis}`;
}
export function fitHitsToBudget(hits, options = {}) {
    if (!Array.isArray(hits))
        throw new TypeError('hits must be an array');
    const maxChars = positiveLimit(options.maxChars, DEFAULT_CONTEXT_MAX_CHARS, 'maxChars');
    const maxChunks = positiveLimit(options.maxChunks, DEFAULT_CONTEXT_MAX_CHUNKS, 'maxChunks');
    const maxHitChars = positiveLimit(options.maxHitChars, Number.POSITIVE_INFINITY, 'maxHitChars');
    const ellipsis = options.ellipsis ?? DEFAULT_ELLIPSIS;
    if (typeof ellipsis !== 'string')
        throw new TypeError('ellipsis must be a string');
    const picked = [];
    let usedChars = 0;
    let truncated = false;
    for (const hit of hits) {
        if (picked.length >= maxChunks)
            break;
        let text = hit.text;
        let length = codePointLength(text);
        let cut = false;
        if (length > maxHitChars) {
            const shortened = truncateText(text, maxHitChars, ellipsis);
            if (shortened === null)
                break;
            text = shortened;
            length = codePointLength(text);
            cut = true;
        }
        const room = maxChars - usedChars;
        if (length > room) {
            if (picked.length > 0)
                break;
            const shortened = truncateText(hit.text, room, ellipsis);
            if (shortened === null)
                break;
            text = shortened;
            length = codePointLength(text);
            cut = true;
        }
        picked.push({ ...hit, headings: [...hit.headings], text });
        usedChars += length;
        truncated = truncated || cut;
    }
    return { hits: picked, usedChars, dropped: hits.length - picked.length, truncated };
}
