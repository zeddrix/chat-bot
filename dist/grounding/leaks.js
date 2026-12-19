import { stripUnknownCitations } from './citation-scan.js';
import { LEAK_TEXTS } from './rules.js';
export const TAG = /(?:<|&lt;)\/?(?:documents?|question)(?:\s[^<>]{0,400})?\/?(?:>|&gt;)/giu;
const MAX_COUNT_KEY = 999;
const NEUTRAL_CACHE = new Map();
const PATTERN_CACHE = new Map();
export function escapeRegExp(text) {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
export function leakPattern(text) {
    return new RegExp(`(?:\\d{1,2}\\. )?${escapeRegExp(text)}`, 'g');
}
function countKey(count) {
    return Number.isFinite(count) ? Math.min(Math.max(0, Math.trunc(count)), MAX_COUNT_KEY) : 0;
}
export function neutralLeakTexts(count) {
    const key = countKey(count);
    const cached = NEUTRAL_CACHE.get(key);
    if (cached)
        return cached;
    const found = new Set();
    for (const rule of LEAK_TEXTS) {
        const bare = rule.replace(TAG, '');
        found.add(stripUnknownCitations(bare, key).text);
        found.add(stripUnknownCitations(bare, 0).text);
    }
    const texts = Array.from(found).filter((text) => text !== '' && !LEAK_TEXTS.includes(text));
    NEUTRAL_CACHE.set(key, texts);
    return texts;
}
export function neutralLeakPatterns(count) {
    const key = countKey(count);
    const cached = PATTERN_CACHE.get(key);
    if (cached)
        return cached;
    const patterns = neutralLeakTexts(key).map(leakPattern);
    PATTERN_CACHE.set(key, patterns);
    return patterns;
}
