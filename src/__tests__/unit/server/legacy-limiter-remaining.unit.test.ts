import type { RequestHandler } from '@sveltejs/kit';
import type { SupabaseClient } from '@supabase/supabase-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createChatHandler } from '$lib/server.js';
import type { RequestLocals } from '$lib/server.js';

type HandlerEvent = Parameters<RequestHandler>[0];

interface RpcResult {
	data: unknown;
	error: unknown;
}

let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;

beforeEach(() => {
	fetchMock = vi.fn<typeof fetch>(
		async () =>
			new Response(JSON.stringify({ choices: [{ message: { content: 'Hello from Groq' } }] }), {
				status: 200
			})
	);
	vi.stubGlobal('fetch', fetchMock);
	vi.spyOn(console, 'error').mockImplementation(() => {});
	vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

function handlerFor(check: RpcResult) {
	const rpc = vi.fn(async (name: string): Promise<RpcResult> => {
		return name === 'check_rate_limit' ? check : { data: null, error: null };
	});
	const handler = createChatHandler({
		apiKey: 'test-key',
		knowledgeBase: { name: 'Acme', description: 'Acme sells anvils.', aboutSection: 'We ship.' },
		getSupabase: () => ({ rpc }) as unknown as SupabaseClient,
		rateLimitConfig: {}
	});
	return { handler, rpc };
}

async function send(handler: RequestHandler): Promise<Response> {
	const request = new Request('http://localhost/api/chat', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ message: 'hi' })
	});
	const locals: RequestLocals = { session: { user: { id: 'user-1' } } };
	return handler({ request, locals } as unknown as HandlerEvent) as Promise<Response>;
}

describe('legacy limiter remaining count', () => {
	const UNKNOWN: Array<[string, unknown]> = [
		['null', null],
		['missing', undefined],
		['a string', '5'],
		['NaN', Number.NaN],
		['an object', {}]
	];

	it.each(UNKNOWN)(
		'given an allowed check whose remaining_hour is %s, when a message is sent, then the chat answers 200 and reports no remaining count',
		async (_label, remainingHour) => {
			const { handler, rpc } = handlerFor({
				data: { allowed: true, remaining_hour: remainingHour, remaining_day: 40 },
				error: null
			});

			const response = await send(handler);

			expect(response.status).toBe(200);
			expect(await response.json()).toStrictEqual({ success: true, message: 'Hello from Groq' });
			expect(fetchMock).toHaveBeenCalledTimes(1);
			expect(rpc.mock.calls.map((call) => call[0])).toEqual([
				'check_rate_limit',
				'increment_rate_limit'
			]);
		}
	);

	it('given a denied check whose remaining_hour is null, when a message is sent, then it is still a 429 and Groq is never called', async () => {
		const { handler } = handlerFor({
			data: { allowed: false, remaining_hour: null, remaining_day: 0 },
			error: null
		});

		const response = await send(handler);

		expect(response.status).toBe(429);
		expect(await response.json()).toStrictEqual({
			success: false,
			error: 'Rate limit exceeded. Please try again later.',
			remaining: 0
		});
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('given a finite remaining_hour, when a message is sent, then the count is reported minus the message just used as before', async () => {
		const { handler } = handlerFor({
			data: { allowed: true, remaining_hour: 7, remaining_day: 40 },
			error: null
		});

		const response = await send(handler);

		expect(await response.json()).toStrictEqual({
			success: true,
			message: 'Hello from Groq',
			remaining: 6
		});
	});

	it('given a check whose allowed flag is not a boolean, when a message is sent, then it still fails closed with the 503 unavailable answer and Groq is never called', async () => {
		for (const allowed of [undefined, null, 'true', 1]) {
			fetchMock.mockClear();
			const { handler } = handlerFor({
				data: { allowed, remaining_hour: 5, remaining_day: 40 },
				error: null
			});

			const response = await send(handler);

			expect(response.status).toBe(503);
			expect(fetchMock).not.toHaveBeenCalled();
		}
	});
});
