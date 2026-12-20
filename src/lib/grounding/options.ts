import {
	DEFAULT_GROUNDING_ASSISTANT_NAME,
	DEFAULT_GROUNDING_MAX_ANSWER_CHARS,
	DEFAULT_GROUNDING_MAX_CONTEXT_CHARS,
	DEFAULT_GROUNDING_MAX_DOCUMENT_CHARS,
	DEFAULT_GROUNDING_MAX_DOCUMENTS,
	DEFAULT_GROUNDING_UNKNOWN_TEXT
} from './constants.js';
import type { GroundingEvent, GroundingOptions } from './types.js';
import { cleanUrl, isRecord, oneLine } from './util.js';

const SLOT_MAX_CHARS = 600;
const URL_MAX_CHARS = 500;

export interface ResolvedGroundingOptions {
	assistantName: string;
	appDescription: string | undefined;
	toneLines: string[];
	languagePolicy: string | undefined;
	unknownText: string;
	escalationText: string | undefined;
	escalationUrl: string | undefined;
	maxDocuments: number;
	maxDocumentChars: number;
	maxContextChars: number;
	maxTokens: number | undefined;
	blocked: RegExp[];
	maxAnswerChars: number;
	toolResultsAreSources: boolean;
	onEvent: ((event: GroundingEvent) => void | Promise<void>) | undefined;
}

function slot(value: unknown, name: string): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== 'string') throw new TypeError(`${name} must be a string`);
	const line = oneLine(value, SLOT_MAX_CHARS);
	if (!line) throw new TypeError(`${name} must not be empty`);
	return line;
}

function limit(value: unknown, fallback: number, name: string, allowInfinity: boolean): number {
	if (value === undefined) return fallback;
	if (allowInfinity && value === Number.POSITIVE_INFINITY) return value;
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
		throw new TypeError(`${name} must be a positive integer`);
	}
	return value;
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function compileBlocked(value: unknown): RegExp[] {
	if (value === undefined) return [];
	if (!Array.isArray(value)) throw new TypeError('blockedPatterns must be an array');
	return value.map((entry: unknown) => {
		if (typeof entry === 'string') {
			if (!entry) throw new TypeError('blockedPatterns entries must not be empty strings');
			return new RegExp(escapeRegExp(entry), 'giu');
		}
		if (entry instanceof RegExp) {
			const flags = entry.flags.replace(/[gy]/g, '');
			return new RegExp(entry.source, `${flags}g`);
		}
		throw new TypeError('blockedPatterns entries must be strings or regular expressions');
	});
}

export function resolveGroundingOptions(options: unknown = {}): ResolvedGroundingOptions {
	if (!isRecord(options)) throw new TypeError('grounding options must be an object');
	const o = options as GroundingOptions;
	if (o.toneLines !== undefined && !Array.isArray(o.toneLines)) {
		throw new TypeError('toneLines must be an array of strings');
	}
	const escalationUrl =
		o.escalationUrl === undefined
			? undefined
			: typeof o.escalationUrl === 'string'
				? cleanUrl(o.escalationUrl, URL_MAX_CHARS)
				: undefined;
	if (o.escalationUrl !== undefined && escalationUrl === undefined) {
		throw new TypeError('escalationUrl must be an http(s) URL or a site path');
	}
	if (o.onEvent !== undefined && typeof o.onEvent !== 'function') {
		throw new TypeError('onEvent must be a function');
	}
	if (o.toolResultsAreSources !== undefined && typeof o.toolResultsAreSources !== 'boolean') {
		throw new TypeError('toolResultsAreSources must be a boolean');
	}
	return {
		assistantName: slot(o.assistantName, 'assistantName') ?? DEFAULT_GROUNDING_ASSISTANT_NAME,
		appDescription: slot(o.appDescription, 'appDescription'),
		toneLines: (o.toneLines ?? []).map((line) => {
			const cleaned = slot(line, 'toneLines entry');
			if (cleaned === undefined) throw new TypeError('toneLines entry must be a string');
			return cleaned;
		}),
		languagePolicy: slot(o.languagePolicy, 'languagePolicy'),
		unknownText: slot(o.unknownText, 'unknownText') ?? DEFAULT_GROUNDING_UNKNOWN_TEXT,
		escalationText: slot(o.escalationText, 'escalationText'),
		escalationUrl,
		maxDocuments: limit(o.maxDocuments, DEFAULT_GROUNDING_MAX_DOCUMENTS, 'maxDocuments', false),
		maxDocumentChars: limit(
			o.maxDocumentChars,
			DEFAULT_GROUNDING_MAX_DOCUMENT_CHARS,
			'maxDocumentChars',
			true
		),
		maxContextChars: limit(
			o.maxContextChars,
			DEFAULT_GROUNDING_MAX_CONTEXT_CHARS,
			'maxContextChars',
			true
		),
		maxTokens: o.maxTokens === undefined ? undefined : limit(o.maxTokens, 1, 'maxTokens', false),
		blocked: compileBlocked(o.blockedPatterns),
		maxAnswerChars: limit(
			o.maxAnswerChars,
			DEFAULT_GROUNDING_MAX_ANSWER_CHARS,
			'maxAnswerChars',
			true
		),
		toolResultsAreSources: o.toolResultsAreSources === true,
		onEvent: o.onEvent
	};
}
