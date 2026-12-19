import type { KnowledgeDocument } from './types.js';

function isHighSurrogate(code: number): boolean {
	return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
	return code >= 0xdc00 && code <= 0xdfff;
}

export function codePointLength(text: string): number {
	let count = 0;
	for (let i = 0; i < text.length; i += 1) {
		if (isHighSurrogate(text.charCodeAt(i)) && i + 1 < text.length) {
			if (isLowSurrogate(text.charCodeAt(i + 1))) i += 1;
		}
		count += 1;
	}
	return count;
}

export function takeCodePoints(text: string, count: number): string {
	if (count <= 0) return '';
	let taken = 0;
	let i = 0;
	while (i < text.length && taken < count) {
		if (
			isHighSurrogate(text.charCodeAt(i)) &&
			i + 1 < text.length &&
			isLowSurrogate(text.charCodeAt(i + 1))
		) {
			i += 2;
		} else {
			i += 1;
		}
		taken += 1;
	}
	return text.slice(0, i);
}

export function takeLastCodePoints(text: string, count: number): string {
	if (count <= 0) return '';
	let taken = 0;
	let i = text.length;
	while (i > 0 && taken < count) {
		if (
			isLowSurrogate(text.charCodeAt(i - 1)) &&
			i - 2 >= 0 &&
			isHighSurrogate(text.charCodeAt(i - 2))
		) {
			i -= 2;
		} else {
			i -= 1;
		}
		taken += 1;
	}
	return text.slice(i);
}

export async function sha256Hex(text: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
	return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function isPlainObject(value: object): boolean {
	const prototype = Object.getPrototypeOf(value) as unknown;
	return prototype === Object.prototype || prototype === null;
}

function canonicalize(value: unknown, path: object[]): string {
	if (value === null) return 'null';
	if (typeof value === 'string') return JSON.stringify(value);
	if (typeof value === 'boolean') return value ? 'true' : 'false';
	if (typeof value === 'number') {
		if (!Number.isFinite(value))
			throw new TypeError('canonical JSON cannot hold a non-finite number');
		return JSON.stringify(value);
	}
	if (typeof value !== 'object')
		throw new TypeError(`canonical JSON cannot hold a ${typeof value}`);
	if (path.includes(value)) throw new TypeError('canonical JSON cannot hold a circular value');
	const next = [...path, value];
	if (Array.isArray(value)) {
		return `[${value.map((item: unknown) => canonicalize(item, next)).join(',')}]`;
	}
	if (!isPlainObject(value)) throw new TypeError('canonical JSON holds plain objects only');
	const entries = Object.entries(value as Record<string, unknown>)
		.filter(([, item]) => item !== undefined)
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalize(item, next)}`).join(',')}}`;
}

export function canonicalJson(value: unknown): string {
	return canonicalize(value, []);
}

export function throwIfAborted(signal: AbortSignal | undefined): void {
	if (!signal?.aborted) return;
	const reason: unknown = signal.reason;
	throw reason ?? new DOMException('The operation was aborted.', 'AbortError');
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function assertKnowledgeDocument(document: unknown): KnowledgeDocument {
	if (
		!isRecord(document) ||
		typeof document.id !== 'string' ||
		!document.id ||
		typeof document.title !== 'string' ||
		typeof document.content !== 'string' ||
		(document.url !== undefined && typeof document.url !== 'string')
	) {
		throw new TypeError('a knowledge document needs id, title and content strings');
	}
	return document as unknown as KnowledgeDocument;
}
