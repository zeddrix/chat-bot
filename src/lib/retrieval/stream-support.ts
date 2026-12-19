import type { GenerateInput } from '../core/types.js';
import { createStreamIterator } from '../core/stream-iterator.js';
import type { ProviderStreamEvent } from '../providers/types.js';
import { isRecord } from './util.js';

export type GenerateStreamFunction = (
	input: GenerateInput
) => AsyncIterable<ProviderStreamEvent> | Promise<AsyncIterable<ProviderStreamEvent>>;

export interface StreamHandle {
	isClosed(): boolean;
	close(): void;
	onClose(callback: () => void): void;
}

function ignore(): void {
	return;
}

export function createStreamHandle(): StreamHandle {
	let closed = false;
	const callbacks: Array<() => void> = [];
	return {
		isClosed: () => closed,
		close() {
			closed = true;
			for (const callback of callbacks.splice(0)) {
				try {
					callback();
				} catch {
					ignore();
				}
			}
		},
		onClose(callback) {
			if (closed) callback();
			else callbacks.push(callback);
		}
	};
}

export function openStream(iterable: unknown): AsyncIterator<ProviderStreamEvent> {
	if (
		!isRecord(iterable) ||
		typeof (iterable as unknown as AsyncIterable<ProviderStreamEvent>)[Symbol.asyncIterator] !==
			'function'
	) {
		throw new TypeError('the provider stream must be an async iterable');
	}
	return (iterable as unknown as AsyncIterable<ProviderStreamEvent>)[Symbol.asyncIterator]();
}

export function releaseStream(iterator: AsyncIterator<ProviderStreamEvent> | undefined): void {
	if (!iterator || typeof iterator.return !== 'function') return;
	try {
		Promise.resolve(iterator.return()).then(ignore, ignore);
	} catch {
		ignore();
	}
}

export async function* forwardStream(
	start: () => AsyncIterable<ProviderStreamEvent> | Promise<AsyncIterable<ProviderStreamEvent>>,
	handle: StreamHandle
): AsyncGenerator<ProviderStreamEvent, void, undefined> {
	if (handle.isClosed()) return;
	const iterator = openStream(await start());
	handle.onClose(() => releaseStream(iterator));
	if (handle.isClosed()) return;
	let finished = false;
	try {
		for (;;) {
			let step: IteratorResult<ProviderStreamEvent>;
			try {
				step = await iterator.next();
			} catch (error) {
				finished = true;
				throw error;
			}
			if (step.done) {
				finished = true;
				return;
			}
			yield step.value;
		}
	} finally {
		if (!finished) handle.close();
	}
}

export function hitEvents(text: string, provider: string): ProviderStreamEvent[] {
	return [
		...(text === '' ? [] : [{ type: 'delta' as const, text }]),
		{ type: 'done', provider, model: provider }
	];
}

export function emitSafely<E>(
	onEvent: ((event: E) => void | Promise<void>) | undefined,
	event: E
): void {
	try {
		const pending = onEvent?.(event);
		if (pending && typeof pending.then === 'function') pending.then(undefined, ignore);
	} catch {
		ignore();
	}
}

export function closableStream(
	body: AsyncGenerator<ProviderStreamEvent, void, undefined>,
	handle: StreamHandle
): AsyncIterableIterator<ProviderStreamEvent> {
	return createStreamIterator(body, () => handle.close());
}
