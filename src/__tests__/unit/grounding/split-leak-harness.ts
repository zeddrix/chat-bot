import type { RetrievedDocument } from '../../../lib/core/types.js';
import { stripUnknownCitations } from '../../../lib/grounding/citation-scan.js';
import { LEAK_TEXTS } from '../../../lib/grounding/rules.js';

export interface Insertion {
	at: number;
	text: string;
}

export interface SplitCase {
	rule: string;
	count: number;
	insertions: Insertion[];
	numbered: boolean;
}

export const RULES: readonly string[] = LEAK_TEXTS;

export const TAG_PIECES: readonly string[] = [
	'<documents>',
	'</documents>',
	'<document number="1" title="x">',
	'<question>',
	'</question>',
	'&lt;documents&gt;',
	'<DOCUMENTS>',
	'<docu<documents>ments>',
	'<documents><question>',
	'<docu<doc<question>uments>ments>'
];

export const EXOTIC_TAG_PIECES: readonly string[] = [
	'<docu [99]ments>',
	'<docu&lt;documents&gt;ments>',
	'<ques [99][98]tion>',
	'<DOCUM&lt;documents&gt;ENTS>',
	'&lt;docu [99]ments&gt;',
	'<docu [9, 8]<question>ments>',
	'< [99]documents>'
];

const TAG_NAMES: readonly string[] = ['documents', 'document', 'question'];
const TAG_NOISE: readonly string[] = [
	'',
	' [99]',
	' [9, 8]',
	'<question>',
	'&lt;documents&gt;',
	' [99]<question>',
	' [0][98]'
];

export const MARKER_PIECES: readonly string[] = [
	' [99]',
	' [0]',
	' [01]',
	' [98, 99]',
	' [99][98]'
];

const TAG_ORACLE = /(?:<|&lt;)\/?(?:documents?|question)(?:\s[^<>]{0,400})?\/?(?:>|&gt;)/giu;

export function seeded(seed: number): () => number {
	let state = seed >>> 0;
	return (): number => {
		state = (state + 0x6d2b79f5) >>> 0;
		let mixed = Math.imul(state ^ (state >>> 15), state | 1);
		mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
		return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
	};
}

export function pick<T>(random: () => number, list: ReadonlyArray<T>): T {
	const index = Math.floor(random() * list.length);
	const found = list[index];
	if (found === undefined) throw new Error('empty list');
	return found;
}

function randomTag(random: () => number): string {
	const name = pick(random, TAG_NAMES);
	const cut = 1 + Math.floor(random() * (name.length - 1));
	const open = pick(random, ['<', '&lt;', '<', '&LT;']);
	const close = pick(random, ['>', '&gt;', '>']);
	const slash = random() < 0.25 ? '/' : '';
	const body = `${name.slice(0, cut)}${pick(random, TAG_NOISE)}${name.slice(cut)}`;
	return `${open}${slash}${random() < 0.3 ? body.toUpperCase() : body}${close}`;
}

export function documentsOf(count: number): RetrievedDocument[] {
	return Array.from({ length: count }, (_unused: unknown, index: number): RetrievedDocument => ({
		id: `d${index}`,
		title: `Doc ${index}`,
		content: `Content of document ${index}`
	}));
}

export function splitRule(rule: string, insertions: ReadonlyArray<Insertion>): string {
	const ordered = [...insertions].sort((a: Insertion, b: Insertion): number => b.at - a.at);
	let text = rule;
	for (const insertion of ordered) {
		text = text.slice(0, insertion.at) + insertion.text + text.slice(insertion.at);
	}
	return text;
}

export function buildSplit(spec: SplitCase): string {
	const body = splitRule(spec.rule, spec.insertions);
	return spec.numbered ? `3. ${body}` : body;
}

export function leakForms(rule: string, count: number): string[] {
	const bare = rule.replace(TAG_ORACLE, '');
	return [rule, bare, stripUnknownCitations(bare, count).text, stripUnknownCitations(bare, 0).text];
}

export function leaksIn(reply: string, count: number): string[] {
	const found: string[] = [];
	for (const rule of RULES) {
		for (const form of leakForms(rule, count)) {
			if (form !== '' && reply.includes(form)) found.push(form);
		}
	}
	return found;
}

export function leadsIn(reply: string, count: number, length: number): string[] {
	const found: string[] = [];
	for (const rule of RULES) {
		for (const form of leakForms(rule, count)) {
			if (form.length >= length && reply.includes(form.slice(0, length))) found.push(form);
		}
	}
	return found;
}

export function markerFits(rule: string, at: number): boolean {
	if (at <= 0 || at >= rule.length) return false;
	if (rule.charAt(at - 1) === ' ') return false;
	let depth = 0;
	for (let index = 0; index < at; index += 1) {
		if (rule.charAt(index) === '[') depth += 1;
		if (rule.charAt(index) === ']') depth -= 1;
	}
	return depth === 0;
}

export function randomCase(random: () => number, markers: boolean, exotic: boolean): SplitCase {
	const rule = pick(random, RULES);
	const count = Math.floor(random() * 4);
	const total = 1 + Math.floor(random() * 4);
	const insertions: Insertion[] = [];
	for (let index = 0; index < total; index += 1) {
		const at = 1 + Math.floor(random() * (rule.length - 1));
		const useMarker = markers && random() < 0.4 && markerFits(rule, at);
		insertions.push({
			at,
			text: useMarker
				? pick(random, MARKER_PIECES)
				: exotic && random() < 0.5
					? randomTag(random)
					: pick(random, exotic ? [...TAG_PIECES, ...EXOTIC_TAG_PIECES] : TAG_PIECES)
		});
	}
	return { rule, count, insertions, numbered: random() < 0.2 };
}

const GRAMMAR_ATOMS: readonly string[] = [
	' ',
	'\t',
	',',
	'1',
	'99',
	'0',
	'[',
	']',
	'&',
	'&l',
	'&lt',
	'&lt;',
	'&gt;',
	'&g',
	'<',
	'>',
	'/',
	'docu',
	'ments',
	'DOCUM',
	'ENTS',
	'question',
	'QUES',
	'tion',
	'document',
	's',
	'Hello ',
	'. ',
	'x ',
	'\n',
	'12. ',
	'(',
	')',
	' [99]',
	'[1]',
	'[1][2]',
	' [9, 8]'
];

export function grammarText(random: () => number, depth: number): string {
	const parts = 1 + Math.floor(random() * 4);
	let out = '';
	for (let index = 0; index < parts; index += 1) out += grammarPart(random, depth);
	return out;
}

function grammarPart(random: () => number, depth: number): string {
	const kind = Math.floor(random() * 12);
	const name = pick(random, TAG_NAMES);
	const cut = 1 + Math.floor(random() * (name.length - 1));
	if (depth <= 0 || kind <= 2) return pick(random, GRAMMAR_ATOMS);
	const inner = grammarText(random, depth - 1);
	if (kind === 3) {
		const rule = pick(random, RULES);
		const from = Math.floor(random() * rule.length);
		return rule.slice(from, from + 1 + Math.floor(random() * 60));
	}
	if (kind === 4) {
		const rule = pick(random, RULES);
		return splitRule(rule, [{ at: 1 + Math.floor(random() * (rule.length - 1)), text: inner }]);
	}
	if (kind === 5) return `<${name.slice(0, cut)}${inner}${name.slice(cut)}>`;
	if (kind === 6) return `&lt;${name.slice(0, cut)}${inner}${name.slice(cut)}&gt;`;
	if (kind === 7) return `[${inner}]`;
	if (kind === 8) return `<${name.slice(0, cut)}${inner}`;
	if (kind === 9) return `[${inner}`;
	if (kind === 10) return inner.toUpperCase();
	return `${inner}${pick(random, GRAMMAR_ATOMS)}`;
}
