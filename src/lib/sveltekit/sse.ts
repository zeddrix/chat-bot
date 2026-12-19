import type { ChatStreamEvent } from '../core/types.js';

export type SseEventName = 'meta' | 'delta' | 'tool' | 'sources' | 'done' | 'error';

export interface SseTimers {
	setInterval(handler: () => void, ms: number): unknown;
	clearInterval(handle: unknown): void;
}

export interface SvelteKitSseOptions {
	heartbeatMs?: number;
	timers?: SseTimers;
}

export interface SseFrame {
	name: SseEventName;
	data: unknown;
	last: boolean;
}

export interface SseStreamOptions extends SvelteKitSseOptions {
	first: ChatStreamEvent;
	iterator: AsyncIterator<ChatStreamEvent>;
	wire(event: ChatStreamEvent): SseFrame | undefined;
	unavailable: SseFrame;
	signal?: AbortSignal;
}

export const DEFAULT_SSE_HEARTBEAT_MS = 15000;
export const MAX_SSE_HEARTBEAT_MS = 2_147_483_647;
export const SSE_HEARTBEAT_FRAME = ': keep-alive\n\n';
export const SSE_RESPONSE_HEADERS: Record<string, string> = {
	'content-type': 'text/event-stream; charset=utf-8',
	'cache-control': 'no-store, no-transform',
	'x-accel-buffering': 'no'
};

const EVENT_STREAM = 'text/event-stream';

const globalTimers: SseTimers = {
	setInterval: (handler, ms) => setInterval(handler, ms),
	clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>)
};

const TICK = Symbol('tick');

function ignore(): void {
	return;
}

export function acceptsEventStream(request: unknown): boolean {
	let accept: unknown;
	try {
		const headers = (request as { headers?: { get(name: string): unknown } } | null | undefined)
			?.headers;
		accept = headers?.get('accept');
	} catch {
		return false;
	}
	if (typeof accept !== 'string') return false;
	return accept.split(',').some((range) => {
		const [type, ...parameters] = range.split(';');
		if (type.trim().toLowerCase() !== EVENT_STREAM) return false;
		return !parameters.some((parameter) => {
			const [key, value] = parameter.split('=');
			return key.trim().toLowerCase() === 'q' && Number(value?.trim()) === 0;
		});
	});
}

export function encodeSseEvent(name: SseEventName, data: unknown): string {
	const json: unknown = JSON.stringify(data);
	if (typeof json !== 'string') throw new TypeError('The event payload is not JSON serializable');
	const line = json.replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029');
	return `event: ${name}\ndata: ${line}\n\n`;
}

export function createSseStream(options: SseStreamOptions): ReadableStream<Uint8Array> {
	const { iterator, wire, unavailable, signal } = options;
	const heartbeatMs = options.heartbeatMs ?? DEFAULT_SSE_HEARTBEAT_MS;
	const timers = options.timers ?? globalTimers;
	const encoder = new TextEncoder();
	let queued: ChatStreamEvent | undefined = options.first;
	let finished = false;
	let armed = false;
	let handle: unknown;
	let wake: (() => void) | undefined;
	let pending: Promise<IteratorResult<ChatStreamEvent>> | undefined;
	let controller: ReadableStreamDefaultController<Uint8Array> | undefined;

	function finish(): void {
		if (finished) return;
		finished = true;
		if (armed) {
			armed = false;
			timers.clearInterval(handle);
		}
		signal?.removeEventListener('abort', onAbort);
		try {
			Promise.resolve(iterator.return?.()).then(ignore, ignore);
		} catch {
			ignore();
		}
	}

	function onAbort(): void {
		finish();
		controller?.close();
	}

	function arm(): void {
		if (armed || heartbeatMs <= 0) return;
		armed = true;
		handle = timers.setInterval(() => wake?.(), heartbeatMs);
	}

	async function advance(): Promise<IteratorResult<ChatStreamEvent> | typeof TICK> {
		arm();
		const read = (pending ??= (async () => iterator.next())());
		const tick = new Promise<typeof TICK>((resolve) => {
			wake = () => resolve(TICK);
		});
		const outcome = await Promise.race([read, tick]);
		if (outcome !== TICK) pending = undefined;
		return outcome;
	}

	function frameOf(event: ChatStreamEvent): { text: string; last: boolean } | undefined {
		try {
			const frame = wire(event);
			if (!frame) return undefined;
			return { text: encodeSseEvent(frame.name, frame.data), last: frame.last };
		} catch {
			return { text: encodeSseEvent(unavailable.name, unavailable.data), last: true };
		}
	}

	function write(
		output: ReadableStreamDefaultController<Uint8Array>,
		text: string,
		last: boolean
	): void {
		output.enqueue(encoder.encode(text));
		if (last) {
			finish();
			output.close();
		}
	}

	async function pull(output: ReadableStreamDefaultController<Uint8Array>): Promise<void> {
		while (!finished) {
			let event: ChatStreamEvent;
			if (queued) {
				event = queued;
				queued = undefined;
			} else {
				let outcome: IteratorResult<ChatStreamEvent> | typeof TICK;
				try {
					outcome = await advance();
				} catch {
					if (finished) return;
					write(output, encodeSseEvent(unavailable.name, unavailable.data), true);
					return;
				}
				if (finished) return;
				if (outcome === TICK) {
					output.enqueue(encoder.encode(SSE_HEARTBEAT_FRAME));
					return;
				}
				if (outcome.done) {
					finish();
					output.close();
					return;
				}
				event = outcome.value;
			}
			const frame = frameOf(event);
			if (frame) {
				write(output, frame.text, frame.last);
				return;
			}
		}
	}

	return new ReadableStream<Uint8Array>(
		{
			start(output) {
				controller = output;
				if (!signal) return;
				if (signal.aborted) onAbort();
				else signal.addEventListener('abort', onAbort, { once: true });
			},
			pull,
			cancel() {
				finish();
			}
		},
		{ highWaterMark: 0 }
	);
}
