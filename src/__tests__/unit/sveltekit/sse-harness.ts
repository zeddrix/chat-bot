import type { ChatStreamEvent } from '../../../lib/core/types.js';
import type { SseFrame } from '../../../lib/sveltekit/sse.js';

interface ParsedEvent {
	kind: 'event';
	event: string;
	data: string;
}

interface ParsedComment {
	kind: 'comment';
	text: string;
}

type ParsedItem = ParsedEvent | ParsedComment;

export interface ParsedStream {
	items: ParsedItem[];
	events: ParsedEvent[];
	comments: ParsedComment[];
	incomplete: boolean;
}

export function parseEventStream(input: string): ParsedStream {
	const text = input.startsWith('﻿') ? input.slice(1) : input;
	const items: ParsedItem[] = [];
	let data: string[] = [];
	let eventType = '';
	let position = 0;
	let incomplete = false;

	function dispatch(): void {
		if (data.length > 0) {
			items.push({
				kind: 'event',
				event: eventType === '' ? 'message' : eventType,
				data: data.join('\n')
			});
		}
		data = [];
		eventType = '';
	}

	function apply(line: string): void {
		if (line === '') {
			dispatch();
			return;
		}
		if (line.startsWith(':')) {
			items.push({ kind: 'comment', text: line.slice(1) });
			return;
		}
		const colon = line.indexOf(':');
		const field = colon === -1 ? line : line.slice(0, colon);
		let value = colon === -1 ? '' : line.slice(colon + 1);
		if (value.startsWith(' ')) value = value.slice(1);
		if (field === 'data') data.push(value);
		else if (field === 'event') eventType = value;
	}

	while (position < text.length) {
		let end = position;
		while (end < text.length && text[end] !== '\n' && text[end] !== '\r') end += 1;
		if (end >= text.length) {
			incomplete = true;
			break;
		}
		const line = text.slice(position, end);
		position = end + 1;
		if (text[end] === '\r' && text[position] === '\n') position += 1;
		apply(line);
	}
	if (data.length > 0 || eventType !== '') incomplete = true;
	return {
		items,
		events: items.filter((item): item is ParsedEvent => item.kind === 'event'),
		comments: items.filter((item): item is ParsedComment => item.kind === 'comment'),
		incomplete
	};
}

export interface TextReader {
	read(): Promise<string | undefined>;
	readAll(): Promise<string>;
	cancel(reason?: unknown): Promise<void>;
}

export function textReader(stream: ReadableStream<Uint8Array>): TextReader {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	return {
		async read(): Promise<string | undefined> {
			const result = await reader.read();
			return result.done ? undefined : decoder.decode(result.value);
		},
		async readAll(): Promise<string> {
			let all = '';
			for (;;) {
				const result = await reader.read();
				if (result.done) return all;
				all += decoder.decode(result.value);
			}
		},
		cancel(reason?: unknown): Promise<void> {
			return reader.cancel(reason);
		}
	};
}

export function bodyOf(response: Response): ReadableStream<Uint8Array> {
	if (!response.body) throw new Error('the response has no body');
	return response.body;
}

export interface ControlledEvents extends AsyncIterableIterator<ChatStreamEvent> {
	push(event: ChatStreamEvent): void;
	end(): void;
	fail(error: unknown): void;
	readonly reads: number;
	readonly returned: number;
	readonly outstanding: number;
	readonly maxOutstanding: number;
}

interface Waiter {
	resolve(result: IteratorResult<ChatStreamEvent>): void;
	reject(error: unknown): void;
}

export function controlledEvents(): ControlledEvents {
	const queue: Array<IteratorResult<ChatStreamEvent> | { error: unknown }> = [];
	const waiters: Waiter[] = [];
	let reads = 0;
	let returned = 0;
	let maxOutstanding = 0;
	let closed = false;

	function settle(): void {
		while (waiters.length > 0 && queue.length > 0) {
			const waiter = waiters.shift();
			const head = queue.shift();
			if (!waiter || !head) return;
			if ('error' in head) waiter.reject(head.error);
			else waiter.resolve(head);
		}
	}

	const iterator: ControlledEvents = {
		next(): Promise<IteratorResult<ChatStreamEvent>> {
			reads += 1;
			return new Promise<IteratorResult<ChatStreamEvent>>((resolve, reject) => {
				if (closed) {
					resolve({ done: true, value: undefined });
					return;
				}
				waiters.push({ resolve, reject });
				maxOutstanding = Math.max(maxOutstanding, waiters.length);
				settle();
			});
		},
		return(): Promise<IteratorResult<ChatStreamEvent>> {
			returned += 1;
			closed = true;
			for (const waiter of waiters.splice(0)) waiter.resolve({ done: true, value: undefined });
			return Promise.resolve({ done: true, value: undefined });
		},
		[Symbol.asyncIterator](): ControlledEvents {
			return iterator;
		},
		push(event: ChatStreamEvent): void {
			queue.push({ done: false, value: event });
			settle();
		},
		end(): void {
			queue.push({ done: true, value: undefined });
			settle();
		},
		fail(error: unknown): void {
			queue.push({ error });
			settle();
		},
		get reads(): number {
			return reads;
		},
		get returned(): number {
			return returned;
		},
		get outstanding(): number {
			return waiters.length;
		},
		get maxOutstanding(): number {
			return maxOutstanding;
		}
	};
	return iterator;
}

export function metaOf(extra: { sessionToken?: string; remaining?: number } = {}): ChatStreamEvent {
	return { type: 'meta', ...extra };
}

export function deltaOf(text: string): ChatStreamEvent {
	return { type: 'delta', text };
}

export function doneOf(reply: string): ChatStreamEvent {
	return { type: 'done', reply, userMessage: 'q', documents: [] };
}

export function errorOf(): ChatStreamEvent {
	return { type: 'error', code: 'CHAT_UNAVAILABLE', stage: 'generate' };
}

export function plainWire(event: ChatStreamEvent): SseFrame | undefined {
	if (event.type === 'meta' || event.type === 'delta' || event.type === 'tool') {
		return { name: event.type, data: event, last: false };
	}
	if (event.type === 'sources') return { name: 'sources', data: event, last: false };
	return { name: event.type, data: event, last: true };
}

export const UNAVAILABLE_FRAME: SseFrame = {
	name: 'error',
	data: { success: false, code: 'CHAT_UNAVAILABLE' },
	last: true
};

export async function flushTurns(turns = 30): Promise<void> {
	for (let index = 0; index < turns; index += 1) await Promise.resolve();
}

export async function settle(): Promise<void> {
	for (let turn = 0; turn < 8; turn += 1) {
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
}

export function unhandledRejections(): { seen: unknown[]; stop(): void } {
	const seen: unknown[] = [];
	const listener = (reason: unknown): void => {
		seen.push(reason);
	};
	process.on('unhandledRejection', listener);
	return {
		seen,
		stop(): void {
			process.off('unhandledRejection', listener);
		}
	};
}

export function seeded(seed: number): () => number {
	let state = seed >>> 0;
	return (): number => {
		state = (state + 0x6d2b79f5) >>> 0;
		let value = state;
		value = Math.imul(value ^ (value >>> 15), value | 1);
		value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
		return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
	};
}

export async function until(predicate: () => boolean, turns = 2000): Promise<void> {
	for (let index = 0; index < turns && !predicate(); index += 1) {
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
	if (!predicate()) throw new Error('condition was not reached');
}
