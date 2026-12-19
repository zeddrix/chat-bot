import { getEventListeners } from 'node:events';
import type { RequestHandler } from '@sveltejs/kit';
import { describe, expect, it, vi } from 'vitest';
import type { GenerateInput } from '../../../lib/core/types.js';
import { createSvelteKitChatHandler } from '../../../lib/sveltekit/handler.js';

function within<T>(promise: Promise<T>, label: string): Promise<T> {
	let done = false;
	const guard = new Promise<never>((_, reject) => {
		const spin = (turns: number) => {
			if (done) return;
			if (turns === 0) reject(new Error(`${label} never settled`));
			else setImmediate(() => spin(turns - 1));
		};
		spin(2000);
	});
	return Promise.race([promise, guard]).finally(() => {
		done = true;
	});
}

vi.setConfig({ testTimeout: 30_000 });

type HandlerEvent = Parameters<RequestHandler>[0];
const NOW = Date.UTC(2026, 11, 19, 18, 0, 0);

function post(body: unknown, signal?: AbortSignal): Request {
	return new Request('http://localhost/api/chat', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body),
		...(signal ? { signal } : {})
	});
}

function eventFor(request: Request | object): HandlerEvent {
	return {
		request,
		locals: {},
		getClientAddress: () => '192.0.2.1'
	} as unknown as HandlerEvent;
}

function build(generate: (input: GenerateInput) => Promise<{ text: string }>) {
	const spy = vi.fn(generate);
	return { spy, handle: createSvelteKitChatHandler({ generate: spy, now: () => NOW }) };
}

describe('createSvelteKitChatHandler abort signal', () => {
	it('given a request, when it is handled, then generate receives the request signal and the success body is unchanged', async () => {
		const { spy, handle } = build(async (input) => ({ text: `echo ${input.userMessage}` }));
		const request = post({ message: 'hi' });

		const response = (await handle(eventFor(request))) as Response;

		expect(response.status).toBe(200);
		expect(await response.json()).toStrictEqual({ success: true, message: 'echo hi' });
		expect(spy.mock.calls[0][0].signal).toBe(request.signal);
		expect(getEventListeners(request.signal, 'abort')).toHaveLength(0);
	});

	it('given a request object without a signal, when it is handled, then generate gets no signal key', async () => {
		const { spy, handle } = build(async () => ({ text: 'fine' }));
		const request = { json: async () => ({ message: 'hi' }) };

		const response = (await handle(eventFor(request))) as Response;

		expect(response.status).toBe(200);
		expect('signal' in spy.mock.calls[0][0]).toBe(false);
	});

	it('given a client that disconnects while the model is answering, when the request signal aborts, then the handler answers 503 CHAT_UNAVAILABLE at once and generate saw the abort', async () => {
		let started: () => void = () => undefined;
		const generating = new Promise<void>((resolve) => {
			started = resolve;
		});
		const { spy, handle } = build(
			() =>
				new Promise(() => {
					started();
				})
		);
		const controller = new AbortController();
		const request = post({ message: 'hi' }, controller.signal);

		const pending = handle(eventFor(request)) as Promise<Response>;
		await generating;
		controller.abort(new Error('secret-reason-xyz'));
		const response = await within(pending, 'pending');
		const text = await response.text();

		expect(response.status).toBe(503);
		expect(JSON.parse(text)).toMatchObject({ success: false, code: 'CHAT_UNAVAILABLE' });
		expect(text).not.toContain('secret-reason-xyz');
		expect(text).not.toContain('cause');
		expect(spy.mock.calls[0][0].signal?.aborted).toBe(true);
		expect(getEventListeners(request.signal, 'abort')).toHaveLength(0);
	});

	it('given a request that was aborted before the handler read it, when it is handled, then it answers 503 and calls no hook', async () => {
		const { spy, handle } = build(async () => ({ text: 'never' }));
		const controller = new AbortController();
		const request = post({ message: 'hi' }, controller.signal);
		controller.abort();

		const response = (await handle(eventFor(request))) as Response;

		expect(response.status).toBe(503);
		expect(spy).not.toHaveBeenCalled();
	});
});
