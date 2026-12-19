import type { RequestHandler } from '@sveltejs/kit';
import { vi } from 'vitest';
import type { Mock } from 'vitest';
import type { GenerateInput } from '../../../lib/core/types.js';
import { createSvelteKitChatHandler } from '../../../lib/sveltekit/handler.js';
import type { SvelteKitChatHandlerConfig } from '../../../lib/sveltekit/handler.js';
import { bodyOf, parseEventStream, textReader } from './sse-harness.js';
import type { ParsedStream, TextReader } from './sse-harness.js';

type HandlerEvent = Parameters<RequestHandler>[0];

export const NOW: number = Date.UTC(2026, 11, 19, 18, 0, 0);
export const SSE_ACCEPT: Record<string, string> = { accept: 'text/event-stream' };

export function post(
	body: unknown,
	headers: Record<string, string> = SSE_ACCEPT,
	signal?: AbortSignal
): Request {
	return new Request('http://localhost/api/chat', {
		method: 'POST',
		headers: { 'content-type': 'application/json', ...headers },
		body: typeof body === 'string' ? body : JSON.stringify(body),
		...(signal ? { signal } : {})
	});
}

export function eventFor(request: Request | object): HandlerEvent {
	return {
		request,
		locals: {},
		getClientAddress: (): string => '192.0.2.1'
	} as unknown as HandlerEvent;
}

interface Built {
	generate: Mock<(input: GenerateInput) => Promise<{ text: string }>>;
	handle: RequestHandler;
}

export function build(overrides: Partial<SvelteKitChatHandlerConfig> = {}): Built {
	const generate = vi.fn(async (input: GenerateInput): Promise<{ text: string }> => ({
		text: `echo ${input.userMessage}`
	}));
	return {
		generate,
		handle: createSvelteKitChatHandler({ generate, now: (): number => NOW, ...overrides })
	};
}

export async function respond(handle: RequestHandler, request: Request): Promise<Response> {
	return (await handle(eventFor(request))) as Response;
}

export async function readSse(response: Response): Promise<ParsedStream> {
	return parseEventStream(await textReader(bodyOf(response)).readAll());
}

export function readerOf(response: Response): TextReader {
	return textReader(bodyOf(response));
}

interface WirePayload {
	event: string;
	data: Record<string, unknown>;
}

export function payloadsOf(parsed: ParsedStream): WirePayload[] {
	return parsed.events.map((event) => ({
		event: event.event,
		data: JSON.parse(event.data) as Record<string, unknown>
	}));
}

export function namesOf(parsed: ParsedStream): string[] {
	return parsed.events.map((event) => event.event);
}

interface Snapshot {
	status: number;
	headers: Array<[string, string]>;
	text: string;
}

export async function snapshotOf(response: Response): Promise<Snapshot> {
	return {
		status: response.status,
		headers: [...response.headers.entries()].sort((left, right) => left[0].localeCompare(right[0])),
		text: await response.text()
	};
}
