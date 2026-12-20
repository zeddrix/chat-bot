import type { ChatPipelineConfig } from '../core/types.js';
import { stripUnknownCitations } from './citation-scan.js';
import { resolveGroundingOptions, type ResolvedGroundingOptions } from './options.js';
import {
	leakPattern,
	neutralLeakPatterns,
	neutralLeakTexts,
	neutralToolLeakPatterns,
	neutralToolLeakTexts,
	TAG,
	TOOL_MODE_LEAK_TEXTS,
	TOOL_TAG
} from './leaks.js';
import { LEAK_TEXTS } from './rules.js';
import { selectWith } from './select.js';
import type { GroundingEvent, GroundingOptions } from './types.js';
import { codePointLength, takeCodePoints } from './util.js';

interface Mode {
	texts: readonly string[];
	patterns: RegExp[];
	tag: RegExp;
	neutralPatterns(count: number): RegExp[];
	neutralTexts(count: number): string[];
}

const DEFAULT_MODE: Mode = {
	texts: LEAK_TEXTS,
	patterns: LEAK_TEXTS.map(leakPattern),
	tag: TAG,
	neutralPatterns: neutralLeakPatterns,
	neutralTexts: neutralLeakTexts
};

const TOOLS_MODE: Mode = {
	texts: TOOL_MODE_LEAK_TEXTS,
	patterns: TOOL_MODE_LEAK_TEXTS.map(leakPattern),
	tag: TOOL_TAG,
	neutralPatterns: neutralToolLeakPatterns,
	neutralTexts: neutralToolLeakTexts
};

function removeLeak(text: string, leak: string, pattern: RegExp): { text: string; count: number } {
	if (!text.includes(leak)) return { text, count: 0 };
	return removeAll(text, pattern);
}

interface Tally {
	leakedLines: number;
	delimiterTags: number;
	unknownCitations: number;
	blockedMatches: number;
}

function removeAll(text: string, pattern: RegExp): { text: string; count: number } {
	let count = 0;
	const next = text.replace(pattern, () => {
		count += 1;
		return '';
	});
	return { text: next, count };
}

const MAX_PASSES = 8;

function cleanPass(
	text: string,
	count: number,
	blocked: RegExp[],
	tally: Tally,
	mode: Mode
): string | undefined {
	const neutral = mode.neutralPatterns(count);
	const neutralTexts = mode.neutralTexts(count);
	let current = text;
	let pass = 0;
	while (pass <= MAX_PASSES) {
		const before = current;
		for (const [index, leak] of mode.patterns.entries()) {
			const step = removeLeak(current, mode.texts[index] ?? '', leak);
			current = step.text;
			tally.leakedLines += step.count;
		}
		let rounds = 0;
		for (;;) {
			const tags = removeAll(current, mode.tag);
			if (tags.count === 0) break;
			current = tags.text;
			tally.delimiterTags += tags.count;
			if (rounds > 0) pass += 1;
			rounds += 1;
			if (pass > MAX_PASSES) return undefined;
		}
		for (const pattern of blocked) {
			const step = removeAll(current, pattern);
			current = step.text;
			tally.blockedMatches += step.count;
		}
		const citations = stripUnknownCitations(current, count);
		current = citations.text;
		tally.unknownCitations += citations.removed;
		for (const [index, leak] of neutral.entries()) {
			const step = removeLeak(current, neutralTexts[index] ?? '', leak);
			current = step.text;
			tally.leakedLines += step.count;
		}
		if (current === before) return current;
		pass += 1;
	}
	return undefined;
}

function settled(value: string | undefined): string {
	if (value === undefined) throw new Error('the reply did not settle');
	return value;
}

function emit(o: ResolvedGroundingOptions, event: GroundingEvent): void {
	if (!o.onEvent) return;
	try {
		const pending = o.onEvent(event);
		if (pending && typeof pending.then === 'function') pending.then(undefined, () => undefined);
	} catch {
		return;
	}
}

export function createGroundedOutputFilter(
	options: GroundingOptions = {}
): NonNullable<ChatPipelineConfig['filterOutput']> {
	const o = resolveGroundingOptions(options);
	const mode = o.toolResultsAreSources ? TOOLS_MODE : DEFAULT_MODE;
	return ({ text, documents, partial }) => {
		const tally: Tally = {
			leakedLines: 0,
			delimiterTags: 0,
			unknownCitations: 0,
			blockedMatches: 0
		};
		try {
			if (typeof text !== 'string') throw new TypeError('text must be a string');
			const count = selectWith(documents, o).length;
			let result = settled(cleanPass(text, count, o.blocked, tally, mode));
			let truncated = false;
			if (codePointLength(result) > o.maxAnswerChars) {
				truncated = true;
				result = settled(
					cleanPass(
						takeCodePoints(result, o.maxAnswerChars).trimEnd(),
						count,
						o.blocked,
						tally,
						mode
					)
				);
			}
			const changed =
				truncated ||
				tally.leakedLines + tally.delimiterTags + tally.unknownCitations + tally.blockedMatches > 0;
			if (changed && partial !== true) emit(o, { kind: 'filtered', ...tally, truncated });
			return result;
		} catch {
			if (partial !== true) emit(o, { kind: 'error', ...tally, truncated: false });
			return '';
		}
	};
}
