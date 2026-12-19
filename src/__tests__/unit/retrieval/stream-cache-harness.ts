import { getEventListeners } from 'node:events';
import type { ChatContext, GenerateInput } from '../../../lib/core/types.js';
import type { ProviderStreamEvent } from '../../../lib/providers/types.js';
import { createMemoryAnswerCache } from '../../../lib/retrieval/answer-cache.js';
import { withAnswerCacheStream } from '../../../lib/retrieval/stream-cache.js';
import type { GenerateStreamFunction } from '../../../lib/retrieval/stream-support.js';
import type {
	AnswerCacheEvent,
	AnswerCacheOptions,
	MemoryAnswerCache
} from '../../../lib/retrieval/types.js';
import {
	controlledStream,
	type ControlledStream,
	doneEvent,
	textDelta,
	until
} from '../core/stream-harness.js';

export const QUESTION = 'How do I cancel?';
export const CTX: ChatContext = { userId: 'user-1', clientId: '192.0.2.1' };

export function request(
	overrides: Partial<GenerateInput> = {},
	question: string = QUESTION
): GenerateInput {
	return {
		messages: [{ role: 'user', content: question }],
		userMessage: question,
		history: [],
		documents: [],
		ctx: CTX,
		...overrides
	};
}

interface UpstreamCall {
	input: GenerateInput;
	stream: ControlledStream;
}

interface Upstream {
	calls: UpstreamCall[];
	generateStream: GenerateStreamFunction;
	started(count: number): Promise<void>;
}

export function upstream(): Upstream {
	const calls: UpstreamCall[] = [];
	return {
		calls,
		generateStream: (input) => {
			const stream = controlledStream();
			calls.push({ input, stream });
			return stream;
		},
		started: (count) => until(() => calls.length >= count)
	};
}

export function finish(
	call: UpstreamCall,
	pieces: ReadonlyArray<string>,
	extra: ReadonlyArray<ProviderStreamEvent> = []
): void {
	for (const piece of pieces) call.stream.push(textDelta(piece));
	for (const event of extra) call.stream.push(event);
	call.stream.push(doneEvent());
	call.stream.end();
}

export function scripted(
	pieces: ReadonlyArray<string>,
	extra: ReadonlyArray<ProviderStreamEvent> = []
): AsyncIterable<ProviderStreamEvent> {
	const stream = controlledStream();
	for (const piece of pieces) stream.push(textDelta(piece));
	for (const event of extra) stream.push(event);
	stream.push(doneEvent());
	stream.end();
	return stream;
}

export async function drain(
	source: AsyncIterable<ProviderStreamEvent>
): Promise<ProviderStreamEvent[]> {
	const seen: ProviderStreamEvent[] = [];
	for await (const event of source) seen.push(event);
	return seen;
}

export function textOfEvents(events: ReadonlyArray<ProviderStreamEvent>): string {
	return events.map((event) => (event.type === 'delta' ? event.text : '')).join('');
}

export function typesOfEvents(events: ReadonlyArray<ProviderStreamEvent>): string[] {
	return events.map((event) => event.type);
}

export function settle<T>(
	promise: Promise<T>
): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
	return promise.then(
		(value) => ({ ok: true as const, value }),
		(error: unknown) => ({ ok: false as const, error })
	);
}

export function listeners(signal: AbortSignal): number {
	return getEventListeners(signal, 'abort').length;
}

export interface CacheRig extends Upstream {
	cache: MemoryAnswerCache;
	events: AnswerCacheEvent[];
	wrapped: (input: GenerateInput) => AsyncIterableIterator<ProviderStreamEvent>;
}

export function cacheRig(options: Partial<AnswerCacheOptions> = {}): CacheRig {
	const up = upstream();
	const cache = createMemoryAnswerCache();
	const events: AnswerCacheEvent[] = [];
	const wrapped = withAnswerCacheStream(up.generateStream, {
		cache,
		ttlMs: 60_000,
		corpusVersion: 'v1',
		...options,
		onEvent: (event) => {
			events.push(event);
			return options.onEvent?.(event);
		}
	});
	return { ...up, cache, events, wrapped };
}

export function kinds(events: ReadonlyArray<AnswerCacheEvent>): string[] {
	return events.map((event) => (event.op ? `${event.kind}:${event.op}` : event.kind));
}

export function unhandled(): { seen: unknown[]; stop(): void } {
	const seen: unknown[] = [];
	const listener = (reason: unknown) => {
		seen.push(reason);
	};
	process.on('unhandledRejection', listener);
	return {
		seen,
		stop() {
			process.off('unhandledRejection', listener);
		}
	};
}

export async function settleAll(): Promise<void> {
	for (let turn = 0; turn < 5; turn += 1) {
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
}
