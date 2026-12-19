import { vi } from 'vitest';
import { ProviderError } from '../../../lib/providers/errors.js';
import type { ProviderStreamEvent } from '../../../lib/providers/types.js';

export const encoder = new TextEncoder();

export function event(data: unknown): string {
	return `data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`;
}

export function delta(content: string): string {
	return event({ choices: [{ index: 0, delta: { content } }] });
}

export function usageChunk(input: number, output: number): string {
	return event({ choices: [], usage: { prompt_tokens: input, completion_tokens: output } });
}

export function finishChunk(): string {
	return event({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
}

export const DONE = 'data: [DONE]\n\n';

export function toolChunk(
	index: number,
	parts: { id?: string; name?: string; arguments?: string }
): string {
	return event({
		choices: [
			{
				index: 0,
				delta: {
					tool_calls: [
						{
							index,
							...(parts.id !== undefined ? { id: parts.id } : {}),
							type: 'function',
							function: {
								...(parts.name !== undefined ? { name: parts.name } : {}),
								...(parts.arguments !== undefined ? { arguments: parts.arguments } : {})
							}
						}
					]
				}
			}
		]
	});
}

export interface BodyState {
	cancelled: boolean;
}

type Reply = Response | 'network' | 'hang';

interface Call {
	url: string;
	headers: Record<string, string>;
	bodyText: string;
	body: Record<string, unknown>;
	signal: AbortSignal | null;
	model: string;
}

export function streamResponse(
	chunks: ReadonlyArray<string | Uint8Array>,
	options: {
		status?: number;
		headers?: Record<string, string>;
		end?: 'close' | 'stall' | 'error';
		state?: BodyState;
	} = {}
): Response {
	const state = options.state ?? { cancelled: false };
	let next = 0;
	const body = new ReadableStream<Uint8Array>({
		pull(controller) {
			const chunk = chunks[next];
			if (next < chunks.length) {
				next += 1;
				controller.enqueue(typeof chunk === 'string' ? encoder.encode(chunk) : chunk);
				return;
			}
			if (options.end === 'error') controller.error(new TypeError('terminated'));
			else if (options.end === 'stall') return new Promise<void>(() => undefined);
			else controller.close();
		},
		cancel() {
			state.cancelled = true;
		}
	});
	return new Response(body, { status: options.status ?? 200, headers: options.headers });
}

export function controlled(options: { status?: number; headers?: Record<string, string> } = {}): {
	response: Response;
	state: BodyState;
	push(chunk: string | Uint8Array): void;
	end(): void;
	fail(error: unknown): void;
} {
	let ctl: ReadableStreamDefaultController<Uint8Array> | undefined;
	const state: BodyState = { cancelled: false };
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			ctl = controller;
		},
		cancel() {
			state.cancelled = true;
		}
	});
	return {
		response: new Response(body, { status: options.status ?? 200, headers: options.headers }),
		state,
		push(chunk: string | Uint8Array): void {
			ctl?.enqueue(typeof chunk === 'string' ? encoder.encode(chunk) : chunk);
		},
		end(): void {
			ctl?.close();
		},
		fail(error: unknown): void {
			ctl?.error(error);
		}
	};
}

export function fakeFetch(script: (call: Call, index: number) => Reply | Promise<Reply>): {
	fetch: typeof fetch;
	calls: Call[];
} {
	const calls: Call[] = [];
	const fn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
		const bodyText = String(init?.body ?? '{}');
		const body = JSON.parse(bodyText) as Record<string, unknown>;
		const call: Call = {
			url: String(input),
			headers: { ...(init?.headers as Record<string, string>) },
			bodyText,
			body,
			signal: init?.signal ?? null,
			model: String(body.model)
		};
		calls.push(call);
		const reply = await script(call, calls.length - 1);
		if (reply === 'network') throw new TypeError('fetch failed');
		if (reply === 'hang') {
			return new Promise<Response>((_, reject) => {
				init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
			});
		}
		return reply;
	});
	return { fetch: fn as unknown as typeof fetch, calls };
}

export async function collect(
	iterable: AsyncIterable<ProviderStreamEvent>
): Promise<{ events: ProviderStreamEvent[]; error?: ProviderError }> {
	const events: ProviderStreamEvent[] = [];
	try {
		for await (const item of iterable) events.push(item);
	} catch (error) {
		if (!(error instanceof ProviderError)) throw error;
		return { events, error };
	}
	return { events };
}

export function text(events: ReadonlyArray<ProviderStreamEvent>): string {
	return events.flatMap((item) => (item.type === 'delta' ? [item.text] : [])).join('');
}
