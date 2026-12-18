import { detectPromptInjection, sanitizeMessage } from '../server/security.js';
import type { InjectionDetectionResult } from '../types/index.js';
import type { ChatTurn, ClientHistoryOptions, ClientHistoryResult } from './types.js';

const DEFAULT_MAX_TURNS = 10;
const DEFAULT_MAX_TURN_CHARS = 1000;

function spacedForm(raw: string): string {
	return Array.from(raw, (char) => {
		const code = char.charCodeAt(0);
		return code <= 0x1f || code === 0x7f ? ' ' : char;
	}).join('');
}

export function checkInjectionForms(
	raw: string,
	sanitized: string,
	detect: (text: string) => InjectionDetectionResult = detectPromptInjection
): InjectionDetectionResult {
	let suspicious: InjectionDetectionResult | null = null;
	for (const text of [sanitized, spacedForm(raw)]) {
		const result = detect(text);
		if (result.isInjection) return result;
		if (result.isSuspicious && !suspicious) suspicious = result;
	}
	return suspicious ?? { isInjection: false, isSuspicious: false };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function validateClientHistory(
	raw: unknown,
	options: ClientHistoryOptions = {}
): ClientHistoryResult {
	const maxTurns = options.maxTurns ?? DEFAULT_MAX_TURNS;
	const maxTurnChars = options.maxTurnChars ?? DEFAULT_MAX_TURN_CHARS;
	const detect = options.detectInjection ?? detectPromptInjection;
	if (raw === undefined) return { ok: true, turns: [], dropped: 0 };
	if (!Array.isArray(raw)) return { ok: false, code: 'INVALID_HISTORY' };
	if (maxTurns <= 0) return { ok: true, turns: [], dropped: 0 };

	const window = raw.slice(-maxTurns);
	const entries: ChatTurn[] = [];
	for (const entry of window) {
		if (!isPlainObject(entry)) return { ok: false, code: 'INVALID_HISTORY' };
		const { role, content } = entry;
		if ((role !== 'user' && role !== 'assistant') || typeof content !== 'string') {
			return { ok: false, code: 'INVALID_HISTORY' };
		}
		entries.push({ role, content });
	}

	const turns: ChatTurn[] = [];
	let dropped = 0;
	for (const entry of entries) {
		const capped = Array.from(entry.content.slice(0, maxTurnChars * 2))
			.slice(0, maxTurnChars)
			.join('');
		const content = sanitizeMessage(capped, capped.length);
		if (!content) {
			dropped += 1;
			continue;
		}
		const result = checkInjectionForms(capped, content, detect);
		if (result.isInjection) {
			if (entry.role === 'user') return { ok: false, code: 'FLAGGED', rule: result.pattern };
			dropped += 1;
			continue;
		}
		turns.push({ role: entry.role, content });
	}
	return { ok: true, turns, dropped };
}
