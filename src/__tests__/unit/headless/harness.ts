import { vi } from 'vitest';
import type { Mock } from 'vitest';
import type { StreamChatState, StreamChatStore } from '../../../lib/stream/types.js';

const GATE_CODES: string[] = [
	'INVALID_BODY',
	'INVALID_MESSAGE',
	'EMPTY_MESSAGE',
	'MESSAGE_TOO_LONG',
	'INVALID_HISTORY',
	'ACCESS_DENIED',
	'HUMAN_CHECK_REQUIRED',
	'HUMAN_CHECK_FAILED',
	'RATE_LIMITED',
	'BUDGET_EXHAUSTED',
	'FLAGGED',
	'CHAT_UNAVAILABLE'
];

export const ENDPOINT = '/api/chat';
export const NOW = Date.UTC(2026, 11, 20, 9, 0, 0);

const encoder = new TextEncoder();

export function frame(event: string, data: unknown): string {
	return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

export function doneData(over: Record<string, unknown> = {}): Record<string, unknown> {
	return { success: true, message: 'Final answer', ...over };
}

export function errorData(over: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		success: false,
		code: 'CHAT_UNAVAILABLE',
		error: 'Support chat is not available at the moment.',
		status: 503,
		...over
	};
}

export function bytes(text: string): Uint8Array {
	return encoder.encode(text);
}

export function splitBytes(data: Uint8Array, sizes: number[]): Uint8Array[] {
	const parts: Uint8Array[] = [];
	let at = 0;
	let index = 0;
	while (at < data.length) {
		const size = Math.max(1, sizes[index % sizes.length]);
		parts.push(data.slice(at, at + size));
		at += size;
		index += 1;
	}
	return parts;
}

export function bodyOfChunks(chunks: Array<Uint8Array | string>): ReadableStream<Uint8Array> {
	let index = 0;
	return new ReadableStream<Uint8Array>({
		pull(controller) {
			if (index >= chunks.length) {
				controller.close();
				return;
			}
			const chunk = chunks[index];
			index += 1;
			controller.enqueue(typeof chunk === 'string' ? encoder.encode(chunk) : chunk);
		}
	});
}

export interface ControlledBody {
	body: ReadableStream<Uint8Array>;
	push(chunk: Uint8Array | string): void;
	close(): void;
	fail(reason: unknown): void;
	readonly cancelled: Mock<(reason?: unknown) => void>;
}

export function controlledBody(): ControlledBody {
	let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
	const cancelled = vi.fn<(reason?: unknown) => void>();
	const body = new ReadableStream<Uint8Array>({
		start(output) {
			controller = output;
		},
		cancel(reason) {
			cancelled(reason);
		}
	});
	return {
		body,
		cancelled,
		push(chunk) {
			try {
				controller?.enqueue(typeof chunk === 'string' ? encoder.encode(chunk) : chunk);
			} catch {
				return;
			}
		},
		close() {
			try {
				controller?.close();
			} catch {
				return;
			}
		},
		fail(reason) {
			controller?.error(reason);
		}
	};
}

export function sseResponse(
	body: ReadableStream<Uint8Array> | string,
	status = 200,
	contentType = 'text/event-stream; charset=utf-8'
): Response {
	return new Response(body, { status, headers: { 'content-type': contentType } });
}

export function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { 'content-type': 'application/json' }
	});
}

export async function tick(times = 3): Promise<void> {
	for (let index = 0; index < times; index += 1) {
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
}

export interface Deferred<T> {
	promise: Promise<T>;
	resolve(value: T): void;
	reject(reason: unknown): void;
}

export function deferred<T>(): Deferred<T> {
	let resolve: (value: T) => void = () => {};
	let reject: (reason: unknown) => void = () => {};
	const promise = new Promise<T>((onResolve, onReject) => {
		resolve = onResolve;
		reject = onReject;
	});
	return { promise, resolve, reject };
}

export type FetchMock = Mock<typeof fetch>;

export function fetchMock(): FetchMock {
	return vi.fn<typeof fetch>();
}

export function sentBody(mock: FetchMock, callIndex = 0): Record<string, unknown> {
	return JSON.parse(String(mock.mock.calls[callIndex][1]?.body)) as Record<string, unknown>;
}

export function sentSignal(mock: FetchMock, callIndex = 0): AbortSignal {
	const signal = mock.mock.calls[callIndex][1]?.signal;
	if (!signal) throw new Error('no signal was sent');
	return signal;
}

export interface Recorder {
	snapshots: StreamChatState[];
	stop(): void;
}

export function record(store: StreamChatStore): Recorder {
	const snapshots: StreamChatState[] = [];
	const stop = store.subscribe((state) => {
		snapshots.push(state);
	});
	return { snapshots, stop };
}

export function firstWithError(recorder: Recorder): StreamChatState | undefined {
	return recorder.snapshots.find((state) => state.error !== null);
}

export function lastOf(recorder: Recorder): StreamChatState {
	return recorder.snapshots[recorder.snapshots.length - 1];
}

export function assertConsistent(state: StreamChatState): string[] {
	const problems: string[] = [];
	const streaming = state.messages.filter((message) => message.streaming === true);
	if (state.isLoading !== (state.phase !== 'idle'))
		problems.push('isLoading does not follow phase');
	if (streaming.length > 1) problems.push('more than one streaming message');
	if (state.phase === 'idle' && streaming.length > 0)
		problems.push('idle with a streaming message');
	if (state.error && state.phase !== 'idle') problems.push('error while loading');
	if (state.error && streaming.length > 0) problems.push('error with a partial message');
	if (state.gate && !state.error) problems.push('gate without error');
	if (state.error && !state.gate && GATE_CODES.includes(state.error.code)) {
		problems.push('error with a gate-kind code but no gate');
	}
	if (state.error && state.announcement !== state.error.message) {
		problems.push('error without its announcement');
	}
	if (streaming.length === 1 && streaming[0].role !== 'assistant') {
		problems.push('streaming message is not the assistant');
	}
	return problems;
}

export function seeded(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return state / 0x100000000;
	};
}
