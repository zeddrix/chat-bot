import { vi } from 'vitest';
import type {
	ChatContext,
	ChatEvent,
	ChatPipelineConfig,
	ChatStreamEvent,
	GenerateInput
} from '../../../lib/core/types.js';
import type { ProviderStreamEvent } from '../../../lib/providers/types.js';

export const NOW = Date.UTC(2026, 11, 19, 12, 0, 0);
export const SECRET = 'stream-session-secret-0123456789';
export const CTX: ChatContext = { userId: 'user-1', clientId: '203.0.113.9' };

export interface Deferred<T> {
	promise: Promise<T>;
	resolve(value: T): void;
	reject(error: unknown): void;
}

export function deferred<T>(): Deferred<T> {
	let resolve: (value: T) => void = () => undefined;
	let reject: (error: unknown) => void = () => undefined;
	const promise = new Promise<T>((done, fail) => {
		resolve = done;
		reject = fail;
	});
	return { promise, resolve, reject };
}

export function textDelta(text: string): ProviderStreamEvent {
	return { type: 'delta', text };
}

export function usageEvent(inputTokens?: number, outputTokens?: number): ProviderStreamEvent {
	return {
		type: 'usage',
		...(inputTokens !== undefined ? { inputTokens } : {}),
		...(outputTokens !== undefined ? { outputTokens } : {})
	};
}

export function doneEvent(requests?: number): ProviderStreamEvent {
	return {
		type: 'done',
		provider: 'fake',
		model: 'fake-1',
		...(requests !== undefined ? { requests } : {})
	};
}

export async function* eventsOf(
	...list: ReadonlyArray<ProviderStreamEvent>
): AsyncGenerator<ProviderStreamEvent, void, undefined> {
	for (const event of list) yield event;
}

export function textStream(
	pieces: ReadonlyArray<string>,
	extra: ReadonlyArray<ProviderStreamEvent> = []
): AsyncIterable<ProviderStreamEvent> {
	return eventsOf(...pieces.map(textDelta), ...extra, doneEvent());
}

export interface ControlledStream extends AsyncIterable<ProviderStreamEvent> {
	push(event: ProviderStreamEvent): void;
	end(): void;
	fail(error: unknown): void;
	readonly returned: number;
	readonly reads: number;
}

export function controlledStream(): ControlledStream {
	const queue: IteratorResult<ProviderStreamEvent>[] = [];
	let failure: { error: unknown } | undefined;
	let waiter: Deferred<void> | undefined;
	let returned = 0;
	let reads = 0;
	const wake = () => {
		waiter?.resolve();
		waiter = undefined;
	};
	const iterator: AsyncIterator<ProviderStreamEvent> = {
		async next() {
			reads += 1;
			for (;;) {
				const head = queue.shift();
				if (head) return head;
				if (failure) throw failure.error;
				waiter = deferred<void>();
				await waiter.promise;
			}
		},
		async return() {
			returned += 1;
			return { done: true, value: undefined };
		}
	};
	return {
		[Symbol.asyncIterator]: () => iterator,
		push(event) {
			queue.push({ done: false, value: event });
			wake();
		},
		end() {
			queue.push({ done: true, value: undefined });
			wake();
		},
		fail(error) {
			failure = { error };
			wake();
		},
		get returned() {
			return returned;
		},
		get reads() {
			return reads;
		}
	};
}

export interface GenerateStreamProbe {
	generateStream: NonNullable<ChatPipelineConfig['generateStream']>;
	inputs: GenerateInput[];
}

export function probeStream(
	make: (input: GenerateInput, call: number) => AsyncIterable<ProviderStreamEvent>
): GenerateStreamProbe {
	const inputs: GenerateInput[] = [];
	return {
		inputs,
		generateStream: (input) => {
			inputs.push(input);
			return make(input, inputs.length - 1);
		}
	};
}

export async function collect(
	iterator: AsyncIterable<ChatStreamEvent>
): Promise<ChatStreamEvent[]> {
	const seen: ChatStreamEvent[] = [];
	for await (const event of iterator) seen.push(event);
	return seen;
}

export function typesOf(events: ReadonlyArray<ChatStreamEvent>): string[] {
	return events.map((event) => event.type);
}

export function textOf(events: ReadonlyArray<ChatStreamEvent>): string {
	return events.map((event) => (event.type === 'delta' ? event.text : '')).join('');
}

export function lastOf(events: ReadonlyArray<ChatStreamEvent>): ChatStreamEvent {
	const last = events[events.length - 1];
	if (!last) throw new Error('no events');
	return last;
}

export function kindsOf(events: ReadonlyArray<ChatEvent>): string[] {
	return events.map((event) => event.kind);
}

export function recorder(): { events: ChatEvent[]; onEvent: (event: ChatEvent) => void } {
	const events: ChatEvent[] = [];
	return {
		events,
		onEvent: vi.fn((event: ChatEvent) => {
			events.push(event);
		})
	};
}

export async function flush(turns = 10): Promise<void> {
	for (let index = 0; index < turns; index += 1) await Promise.resolve();
}

export async function until(predicate: () => boolean, turns = 2000): Promise<void> {
	for (let index = 0; index < turns && !predicate(); index += 1) {
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
	if (!predicate()) throw new Error('condition was not reached');
}

export function maskSessions(events: ReadonlyArray<ChatEvent>): ChatEvent[] {
	return events.map((event) => ({ ...event, sessionId: event.sessionId ? 'session' : null }));
}
