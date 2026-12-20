import { stripUnknownCitations } from './citation-scan.js';
import { LEAK_TEXTS, TOOL_LEAK_TEXTS } from './rules.js';

export const TAG = /(?:<|&lt;)\/?(?:documents?|question)(?:\s[^<>]{0,400})?\/?(?:>|&gt;)/giu;

export const TOOL_TAG =
	/(?:<|&lt;)\/?(?:documents?|question|tool_result)(?:\s[^<>]{0,400})?\/?(?:>|&gt;)/giu;

export const TOOL_MODE_LEAK_TEXTS: readonly string[] = [...LEAK_TEXTS, ...TOOL_LEAK_TEXTS];

const MAX_COUNT_KEY = 999;
const NEUTRAL_CACHE = new Map<number, string[]>();
const PATTERN_CACHE = new Map<number, RegExp[]>();
const TOOL_NEUTRAL_CACHE = new Map<number, string[]>();
const TOOL_PATTERN_CACHE = new Map<number, RegExp[]>();

export function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function leakPattern(text: string): RegExp {
	return new RegExp(`(?:\\d{1,2}\\. )?${escapeRegExp(text)}`, 'g');
}

function countKey(count: number): number {
	return Number.isFinite(count) ? Math.min(Math.max(0, Math.trunc(count)), MAX_COUNT_KEY) : 0;
}

function neutralFrom(rules: readonly string[], tag: RegExp, key: number): string[] {
	const found = new Set<string>();
	for (const rule of rules) {
		const bare = rule.replace(tag, '');
		found.add(stripUnknownCitations(bare, key).text);
		found.add(stripUnknownCitations(bare, 0).text);
	}
	return Array.from(found).filter((text) => text !== '' && !rules.includes(text));
}

export function neutralLeakTexts(count: number): string[] {
	const key = countKey(count);
	const cached = NEUTRAL_CACHE.get(key);
	if (cached) return cached;
	const texts = neutralFrom(LEAK_TEXTS, TAG, key);
	NEUTRAL_CACHE.set(key, texts);
	return texts;
}

export function neutralLeakPatterns(count: number): RegExp[] {
	const key = countKey(count);
	const cached = PATTERN_CACHE.get(key);
	if (cached) return cached;
	const patterns = neutralLeakTexts(key).map(leakPattern);
	PATTERN_CACHE.set(key, patterns);
	return patterns;
}

export function neutralToolLeakTexts(count: number): string[] {
	const key = countKey(count);
	const cached = TOOL_NEUTRAL_CACHE.get(key);
	if (cached) return cached;
	const texts = neutralFrom(TOOL_MODE_LEAK_TEXTS, TOOL_TAG, key);
	TOOL_NEUTRAL_CACHE.set(key, texts);
	return texts;
}

export function neutralToolLeakPatterns(count: number): RegExp[] {
	const key = countKey(count);
	const cached = TOOL_PATTERN_CACHE.get(key);
	if (cached) return cached;
	const patterns = neutralToolLeakTexts(key).map(leakPattern);
	TOOL_PATTERN_CACHE.set(key, patterns);
	return patterns;
}
