import { getEventListeners } from 'node:events';
import { expect, vi } from 'vitest';
import type { AnthropicClientLike } from '../../../lib/providers/types.js';

export function messageStart(
	options: { model?: string; input?: number; output?: number } = {}
): Record<string, unknown> {
	return {
		type: 'message_start',
		message: {
			id: 'msg_1',
			type: 'message',
			role: 'assistant',
			model: options.model ?? 'claude-opus-5-5',
			content: [],
			stop_reason: null,
			usage: {
				...(options.input !== undefined ? { input_tokens: options.input } : {}),
				...(options.output !== undefined ? { output_tokens: options.output } : {})
			}
		}
	};
}

export function textStart(index: number): Record<string, unknown> {
	return { type: 'content_block_start', index, content_block: { type: 'text', text: '' } };
}

export function textDelta(index: number, content: string): Record<string, unknown> {
	return { type: 'content_block_delta', index, delta: { type: 'text_delta', text: content } };
}

export function toolStart(index: number, id: string, name: string): Record<string, unknown> {
	return {
		type: 'content_block_start',
		index,
		content_block: { type: 'tool_use', id, name, input: {} }
	};
}

export function jsonDelta(index: number, partial: string): Record<string, unknown> {
	return {
		type: 'content_block_delta',
		index,
		delta: { type: 'input_json_delta', partial_json: partial }
	};
}

export function blockStop(index: number): Record<string, unknown> {
	return { type: 'content_block_stop', index };
}

export function messageDelta(
	options: { stopReason?: string | null; category?: string; output?: number; input?: number } = {}
): Record<string, unknown> {
	return {
		type: 'message_delta',
		delta: {
			stop_reason: options.stopReason === undefined ? 'end_turn' : options.stopReason,
			stop_sequence: null,
			stop_details: options.category !== undefined ? { category: options.category } : null
		},
		usage: {
			...(options.output !== undefined ? { output_tokens: options.output } : {}),
			...(options.input !== undefined ? { input_tokens: options.input } : {})
		}
	};
}

export const MESSAGE_STOP: Record<string, unknown> = { type: 'message_stop' };
export const PING: Record<string, unknown> = { type: 'ping' };

export function errorEvent(
	type: string,
	message: string = 'upstream detail'
): Record<string, unknown> {
	return { type: 'error', error: { type, message } };
}

export function turn(
	parts: ReadonlyArray<string>,
	options: { model?: string; input?: number; output?: number; stopReason?: string } = {}
): Record<string, unknown>[] {
	return [
		messageStart({ model: options.model, input: options.input }),
		textStart(0),
		...parts.map((part) => textDelta(0, part)),
		blockStop(0),
		messageDelta({ stopReason: options.stopReason, output: options.output }),
		MESSAGE_STOP
	];
}

export function toolTurn(
	calls: ReadonlyArray<{ id: string; name: string; input: ReadonlyArray<string> }>,
	options: { preamble?: ReadonlyArray<string>; input?: number; output?: number } = {}
): Record<string, unknown>[] {
	const preamble = options.preamble ?? [];
	const offset = preamble.length > 0 ? 1 : 0;
	return [
		messageStart({ input: options.input }),
		...(preamble.length > 0
			? [textStart(0), ...preamble.map((part) => textDelta(0, part)), blockStop(0)]
			: []),
		...calls.flatMap((call, index) => [
			toolStart(index + offset, call.id, call.name),
			...call.input.map((part) => jsonDelta(index + offset, part)),
			blockStop(index + offset)
		]),
		messageDelta({ stopReason: 'tool_use', output: options.output }),
		MESSAGE_STOP
	];
}

export interface FakeStreamState {
	nexts: number;
	returns: number;
	iterators: number;
	aborted: boolean;
}

export interface FakeStream extends AsyncIterable<unknown> {
	state: FakeStreamState;
	push(event: unknown): void;
	end(): void;
	fail(error: unknown): void;
	attach(signal: AbortSignal | undefined): void;
}

export function abortError(): Error {
	return Object.assign(new Error('Request was aborted.'), { name: 'APIUserAbortError' });
}

type Entry =
	{ kind: 'value'; value: unknown } | { kind: 'end' } | { kind: 'error'; error: unknown };

interface Waiter {
	resolve(result: IteratorResult<unknown>): void;
	reject(error: unknown): void;
}

export function controlledStream(
	events: ReadonlyArray<unknown> = [],
	options: { end?: 'close' | 'stall' | 'error'; error?: unknown; ignoresSignal?: boolean } = {}
): FakeStream {
	const queue: Entry[] = events.map((value) => ({ kind: 'value', value }));
	if (options.end === 'error') {
		queue.push({ kind: 'error', error: options.error ?? new TypeError('terminated') });
	} else if (options.end !== 'stall') {
		queue.push({ kind: 'end' });
	}
	const state: FakeStreamState = { nexts: 0, returns: 0, iterators: 0, aborted: false };
	let waiter: Waiter | null = null;
	let closed = false;

	function settle(entry: Entry, target: Waiter): void {
		if (entry.kind === 'value') target.resolve({ done: false, value: entry.value });
		else if (entry.kind === 'end') target.resolve({ done: true, value: undefined });
		else target.reject(entry.error);
	}

	const iterator: AsyncIterator<unknown> = {
		next() {
			state.nexts += 1;
			if (closed) return Promise.resolve({ done: true, value: undefined });
			const entry = queue.shift();
			if (entry) {
				return new Promise((resolve, reject) => settle(entry, { resolve, reject }));
			}
			return new Promise((resolve, reject) => {
				waiter = { resolve, reject };
			});
		},
		return() {
			state.returns += 1;
			closed = true;
			const pending = waiter;
			waiter = null;
			pending?.resolve({ done: true, value: undefined });
			return Promise.resolve({ done: true, value: undefined });
		}
	};

	function deliver(entry: Entry): void {
		if (closed) return;
		const pending = waiter;
		if (pending) {
			waiter = null;
			settle(entry, pending);
		} else queue.push(entry);
	}

	return {
		state,
		[Symbol.asyncIterator]() {
			state.iterators += 1;
			return iterator;
		},
		push(event) {
			deliver({ kind: 'value', value: event });
		},
		end() {
			deliver({ kind: 'end' });
		},
		fail(error) {
			deliver({ kind: 'error', error });
		},
		attach(signal) {
			if (!signal || options.ignoresSignal) return;
			const onAbort = (): void => {
				state.aborted = true;
				const pending = waiter;
				waiter = null;
				pending?.reject(abortError());
				queue.length = 0;
				queue.push({ kind: 'error', error: abortError() });
			};
			if (signal.aborted) onAbort();
			else signal.addEventListener('abort', onAbort, { once: true });
		}
	};
}

export interface CreateCall {
	params: Record<string, unknown>;
	options: { timeout?: number; signal?: AbortSignal } | undefined;
}

export type Reply =
	FakeStream | Error | 'hang' | { late: FakeStream; release: () => void } | { raw: unknown };

export function fakeClient(script: (call: CreateCall, index: number) => Reply | Promise<Reply>): {
	client: AnthropicClientLike;
	create: ReturnType<typeof vi.fn>;
	calls: CreateCall[];
} {
	const calls: CreateCall[] = [];
	const create = vi.fn(
		async (
			params: Record<string, unknown>,
			options?: { timeout?: number; signal?: AbortSignal }
		) => {
			const call: CreateCall = { params, options };
			calls.push(call);
			const reply = await script(call, calls.length - 1);
			if (reply instanceof Error) throw reply;
			if (reply === 'hang') {
				return new Promise<never>((_, reject) => {
					options?.signal?.addEventListener('abort', () => reject(abortError()), { once: true });
				});
			}
			if ('raw' in reply) return reply.raw;
			if ('late' in reply) {
				return new Promise<unknown>((resolve) => {
					reply.late.attach(options?.signal);
					reply.release = () => resolve(reply.late);
				});
			}
			reply.attach(options?.signal);
			return reply;
		}
	);
	return { client: { beta: { messages: { create } } } as AnthropicClientLike, create, calls };
}

export function expectClean(
	signal: AbortSignal | undefined,
	stream: FakeStream | undefined = undefined
): void {
	expect(vi.getTimerCount()).toBe(0);
	if (signal) expect(getEventListeners(signal, 'abort')).toHaveLength(0);
	if (stream) expect(stream.state.returns).toBe(1);
}
