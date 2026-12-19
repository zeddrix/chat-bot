import type { AccessDenialReason, ChatSource, SignedTurn } from '../core/types.js';
import type { ClientSseFrame } from './sse-frames.js';

export class StreamProtocolError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'StreamProtocolError';
	}
}

export interface WireMeta {
	type: 'meta';
	sessionToken?: string;
	remaining?: number;
}

export interface WireDelta {
	type: 'delta';
	text: string;
}

export interface WireTool {
	type: 'tool';
	name: string;
	ok: boolean;
	code?: string;
}

export interface WireSources {
	type: 'sources';
	sources: ChatSource[];
}

export interface WireDone {
	type: 'done';
	message: string;
	sources?: ChatSource[];
	remaining?: number;
	sessionToken?: string;
	turns?: SignedTurn[];
}

export interface WireError {
	type: 'error';
	code?: string;
	error?: string;
	status?: number;
	reason?: AccessDenialReason;
	limiter?: string;
	remaining?: number;
	retryAfterMs?: number;
	flagged?: boolean;
	sessionToken?: string;
}

export type StreamWireEvent = WireMeta | WireDelta | WireTool | WireSources | WireDone | WireError;

const REASONS: readonly string[] = [
	'unconfirmed',
	'banned',
	'cooldown',
	'warmup',
	'guest',
	'forbidden',
	'custom'
];

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
	return typeof value === 'string' ? value : undefined;
}

function count(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function reasonOf(value: unknown): AccessDenialReason | undefined {
	if (typeof value !== 'string' || !REASONS.includes(value)) return undefined;
	return value as AccessDenialReason;
}

function sourceOf(value: unknown): ChatSource | undefined {
	if (!isRecord(value)) return undefined;
	const marker = count(value.marker);
	const id = text(value.id);
	const title = text(value.title);
	if (marker === undefined || id === undefined || title === undefined) return undefined;
	const url = text(value.url);
	const score = count(value.score);
	return {
		marker,
		id,
		title,
		...(url !== undefined ? { url } : {}),
		...(score !== undefined ? { score } : {})
	};
}

function sourcesOf(value: unknown): ChatSource[] | undefined {
	if (!Array.isArray(value)) return undefined;
	return value.map(sourceOf).filter((entry): entry is ChatSource => entry !== undefined);
}

function turnOf(value: unknown): SignedTurn | undefined {
	if (!isRecord(value)) return undefined;
	const { role, content, seq, prev, sig } = value;
	if (role !== 'user' && role !== 'assistant') return undefined;
	if (typeof content !== 'string' || typeof prev !== 'string' || typeof sig !== 'string') {
		return undefined;
	}
	if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) return undefined;
	return { role, content, seq, prev, sig };
}

function turnsOf(value: unknown): SignedTurn[] | undefined {
	if (!Array.isArray(value)) return undefined;
	return value.map(turnOf).filter((entry): entry is SignedTurn => entry !== undefined);
}

function tolerant(value: unknown, read: (item: unknown) => unknown): boolean {
	return value === undefined || read(value) !== undefined;
}

export function readDonePayload(payload: unknown): WireDone | undefined {
	if (!isRecord(payload) || payload.success !== true) return undefined;
	const message = text(payload.message);
	if (message === undefined) return undefined;
	if (!tolerant(payload.remaining, count) || !tolerant(payload.sessionToken, text)) {
		return undefined;
	}
	const sources = sourcesOf(payload.sources);
	const remaining = count(payload.remaining);
	const sessionToken = text(payload.sessionToken);
	const turns = turnsOf(payload.turns);
	return {
		type: 'done',
		message,
		...(sources ? { sources } : {}),
		...(remaining !== undefined ? { remaining } : {}),
		...(sessionToken !== undefined ? { sessionToken } : {}),
		...(turns ? { turns } : {})
	};
}

export function readErrorPayload(
	payload: unknown,
	options: { requireCode?: boolean } = {}
): WireError | undefined {
	if (!isRecord(payload) || payload.success !== false) return undefined;
	const code = text(payload.code);
	if (options.requireCode === true && code === undefined) return undefined;
	const error = text(payload.error);
	const status = count(payload.status);
	const reason = reasonOf(payload.reason);
	const limiter = text(payload.limiter);
	const remaining = count(payload.remaining);
	const retryAfterMs = count(payload.retryAfterMs);
	const sessionToken = text(payload.sessionToken);
	return {
		type: 'error',
		...(code !== undefined ? { code } : {}),
		...(error !== undefined ? { error } : {}),
		...(status !== undefined ? { status } : {}),
		...(reason !== undefined ? { reason } : {}),
		...(limiter !== undefined ? { limiter } : {}),
		...(remaining !== undefined ? { remaining } : {}),
		...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
		...(payload.flagged === true ? { flagged: true } : {}),
		...(sessionToken !== undefined ? { sessionToken } : {})
	};
}

function invalid(event: string): StreamProtocolError {
	return new StreamProtocolError(`The ${event} event has an invalid payload`);
}

export function parseWireEvent(frame: ClientSseFrame): StreamWireEvent | undefined {
	const known = ['meta', 'delta', 'tool', 'sources', 'done', 'error'];
	if (!known.includes(frame.event)) return undefined;
	let payload: unknown;
	try {
		payload = JSON.parse(frame.data);
	} catch {
		throw invalid(frame.event);
	}
	if (!isRecord(payload)) throw invalid(frame.event);
	switch (frame.event) {
		case 'meta': {
			if (!tolerant(payload.remaining, count) || !tolerant(payload.sessionToken, text)) {
				throw invalid('meta');
			}
			const sessionToken = text(payload.sessionToken);
			const remaining = count(payload.remaining);
			return {
				type: 'meta',
				...(sessionToken !== undefined ? { sessionToken } : {}),
				...(remaining !== undefined ? { remaining } : {})
			};
		}
		case 'delta': {
			const value = text(payload.text);
			if (value === undefined) throw invalid('delta');
			return { type: 'delta', text: value };
		}
		case 'tool': {
			const name = text(payload.name);
			if (name === undefined || typeof payload.ok !== 'boolean') throw invalid('tool');
			const code = text(payload.code);
			return { type: 'tool', name, ok: payload.ok, ...(code !== undefined ? { code } : {}) };
		}
		case 'sources': {
			const sources = sourcesOf(payload.sources);
			if (!sources) throw invalid('sources');
			return { type: 'sources', sources };
		}
		case 'done': {
			const done = readDonePayload(payload);
			if (!done) throw invalid('done');
			return done;
		}
		default: {
			const failure = readErrorPayload(payload, { requireCode: true });
			if (!failure) throw invalid('error');
			return failure;
		}
	}
}
