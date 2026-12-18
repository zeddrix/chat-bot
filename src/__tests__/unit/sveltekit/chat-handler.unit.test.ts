import type { RequestHandler } from '@sveltejs/kit';
import { describe, expect, it, vi } from 'vitest';
import {
	DEFAULT_CHAT_ERROR_MESSAGES,
	chatErrorStatus,
	createSvelteKitChatHandler
} from '../../../lib/sveltekit/handler.js';
import type { SvelteKitChatHandlerConfig } from '../../../lib/sveltekit/handler.js';
import type { ChatErrorCode, ChatPipelineFailure, GenerateInput } from '../../../lib/core/types.js';

type HandlerEvent = Parameters<RequestHandler>[0];
const NOW = Date.UTC(2026, 11, 18, 12, 0, 0);

function request(body: string): Request {
	return new Request('http://localhost/api/chat', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body
	});
}

function event(body: unknown, locals: Record<string, unknown> = {}, address = '192.0.2.1') {
	return {
		request: request(typeof body === 'string' ? body : JSON.stringify(body)),
		locals,
		getClientAddress: () => address
	} as unknown as HandlerEvent;
}

function handler(overrides: Partial<SvelteKitChatHandlerConfig> = {}) {
	const generate = vi.fn(async (input: GenerateInput) => ({ text: `echo ${input.userMessage}` }));
	return {
		generate,
		handle: createSvelteKitChatHandler({ generate, now: () => NOW, ...overrides })
	};
}

async function run(h: RequestHandler, e: HandlerEvent) {
	const response = (await h(e)) as Response;
	return { response, body: (await response.json()) as Record<string, unknown> };
}

describe('chatErrorStatus', () => {
	it('given every error code, when mapped, then client errors are 400, access 403 except timed cooldown or warmup 429, limits 429 and outages 503', () => {
		const expected: Record<ChatErrorCode, number> = {
			INVALID_BODY: 400,
			INVALID_MESSAGE: 400,
			EMPTY_MESSAGE: 400,
			MESSAGE_TOO_LONG: 400,
			INVALID_HISTORY: 400,
			FLAGGED: 400,
			ACCESS_DENIED: 403,
			HUMAN_CHECK_REQUIRED: 403,
			HUMAN_CHECK_FAILED: 403,
			RATE_LIMITED: 429,
			BUDGET_EXHAUSTED: 503,
			CHAT_UNAVAILABLE: 503
		};

		for (const [code, status] of Object.entries(expected)) {
			expect(chatErrorStatus(code as ChatErrorCode), code).toBe(status);
			expect(DEFAULT_CHAT_ERROR_MESSAGES[code as ChatErrorCode]).toEqual(expect.any(String));
		}
		expect(chatErrorStatus('ACCESS_DENIED', 'cooldown')).toBe(429);
		expect(chatErrorStatus('ACCESS_DENIED', 'warmup')).toBe(429);
		for (const reason of ['unconfirmed', 'banned', 'guest', 'forbidden', 'custom'] as const) {
			expect(chatErrorStatus('ACCESS_DENIED', reason), reason).toBe(403);
		}
	});
});

describe('createSvelteKitChatHandler', () => {
	it('given a valid message, when posted, then it answers 200 with success, the reply and remaining', async () => {
		const { handle } = handler({
			limiters: [{ name: 'm', consume: () => ({ allowed: true, remaining: 3 }) }]
		});

		const { response, body } = await run(handle, event({ message: 'hi' }));

		expect(response.status).toBe(200);
		expect(response.headers.get('content-type')).toContain('application/json');
		expect(body).toStrictEqual({ success: true, message: 'echo hi', remaining: 3 });
	});

	it('given a session secret, when a reply succeeds, then the session token and signed turns are returned', async () => {
		const { handle } = handler({ session: { secret: 'adapter-secret' } });

		const { body } = await run(handle, event({ message: 'hi' }));

		expect(body).toMatchObject({
			success: true,
			message: 'echo hi',
			sessionToken: expect.any(String)
		});
		expect(body.turns).toEqual([
			expect.objectContaining({ role: 'user', content: 'hi', seq: 0 }),
			expect.objectContaining({ role: 'assistant', content: 'echo hi', seq: 1 })
		]);
	});

	it('given a body that is not JSON, when posted, then it answers 400 INVALID_BODY without running any hook', async () => {
		const getContext = vi.fn(() => ({ userId: null }));
		const { handle, generate } = handler({ getContext });

		const { response, body } = await run(handle, event('{nope'));

		expect(response.status).toBe(400);
		expect(body).toStrictEqual({
			success: false,
			code: 'INVALID_BODY',
			error: DEFAULT_CHAT_ERROR_MESSAGES.INVALID_BODY
		});
		expect(getContext).not.toHaveBeenCalled();
		expect(generate).not.toHaveBeenCalled();
	});

	it('given a message over the cap, when posted, then it answers 400 MESSAGE_TOO_LONG', async () => {
		const { handle } = handler();

		const { response, body } = await run(handle, event({ message: 'x'.repeat(1001) }));

		expect(response.status).toBe(400);
		expect(body).toMatchObject({ success: false, code: 'MESSAGE_TOO_LONG' });
	});

	it('given checkAccess denies with a cooldown, when posted, then it answers 429 with the reason, retry hint and a Retry-After header', async () => {
		const { handle } = handler({
			checkAccess: () => ({ allow: false, reason: 'cooldown', retryAfterMs: 1500 })
		});

		const { response, body } = await run(handle, event({ message: 'hi' }));

		expect(response.status).toBe(429);
		expect(response.headers.get('retry-after')).toBe('2');
		expect(body).toStrictEqual({
			success: false,
			code: 'ACCESS_DENIED',
			error: DEFAULT_CHAT_ERROR_MESSAGES.ACCESS_DENIED,
			reason: 'cooldown',
			retryAfterMs: 1500
		});
	});

	it('given checkAccess denies as banned or with a custom detail, when posted, then it answers 403 and passes the detail through', async () => {
		const banned = handler({ checkAccess: () => ({ allow: false, reason: 'banned' }) });
		const custom = handler({
			checkAccess: () => ({ allow: false, reason: 'custom', detail: 'trial_expired' })
		});

		const first = await run(banned.handle, event({ message: 'hi' }));
		const second = await run(custom.handle, event({ message: 'hi' }));

		expect(first.response.status).toBe(403);
		expect(first.response.headers.get('retry-after')).toBeNull();
		expect(first.body).toMatchObject({ code: 'ACCESS_DENIED', reason: 'banned' });
		expect(second.response.status).toBe(403);
		expect(second.body).toStrictEqual({
			success: false,
			code: 'ACCESS_DENIED',
			error: DEFAULT_CHAT_ERROR_MESSAGES.ACCESS_DENIED,
			reason: 'custom',
			detail: 'trial_expired'
		});
	});

	it('given a statusFor override, when a request fails, then its status wins and an undefined answer keeps the default', async () => {
		const statusFor = vi.fn((result: ChatPipelineFailure) =>
			result.code === 'ACCESS_DENIED' ? 451 : undefined
		);
		const denied = handler({ statusFor, checkAccess: () => ({ allow: false, reason: 'guest' }) });
		const empty = handler({ statusFor });

		const first = await run(denied.handle, event({ message: 'hi' }));
		const second = await run(empty.handle, event({ message: '  ' }));

		expect(first.response.status).toBe(451);
		expect(statusFor).toHaveBeenCalledWith(expect.objectContaining({ code: 'ACCESS_DENIED' }));
		expect(second.response.status).toBe(400);
	});

	it('given the human check passed and a later stage refuses, when posted, then the error body still carries the session token', async () => {
		const flagged = handler({
			session: { secret: 's' },
			verifyHuman: () => true,
			onFlagged: () => ({ cooldown: true, retryAfterMs: 4000 })
		});
		const broke = handler({
			session: { secret: 's' },
			verifyHuman: () => true,
			budget: { isExhausted: () => true, consume: vi.fn() }
		});

		const first = await run(flagged.handle, event({ message: 'jailbreak', humanProof: 'ok' }));
		const second = await run(broke.handle, event({ message: 'hi', humanProof: 'ok' }));

		expect(first.response.status).toBe(400);
		expect(first.response.headers.get('retry-after')).toBe('4');
		expect(first.body).toMatchObject({
			code: 'FLAGGED',
			flagged: true,
			reason: 'cooldown',
			retryAfterMs: 4000,
			sessionToken: expect.any(String)
		});
		expect(second.response.status).toBe(503);
		expect(second.body).toMatchObject({
			code: 'BUDGET_EXHAUSTED',
			sessionToken: expect.any(String)
		});
	});

	it('given a limiter denies, when posted, then it answers 429 naming the limiter with remaining 0 and Retry-After', async () => {
		const { handle } = handler({
			limiters: [
				{ name: 'day', consume: () => ({ allowed: false, remaining: 0, resetAt: NOW + 60_000 }) }
			]
		});

		const { response, body } = await run(handle, event({ message: 'hi' }));

		expect(response.status).toBe(429);
		expect(response.headers.get('retry-after')).toBe('60');
		expect(body).toStrictEqual({
			success: false,
			code: 'RATE_LIMITED',
			error: DEFAULT_CHAT_ERROR_MESSAGES.RATE_LIMITED,
			limiter: 'day',
			remaining: 0,
			retryAfterMs: 60_000
		});
	});

	it('given a flagged message, when posted, then it answers 400 FLAGGED with flagged true', async () => {
		const { handle, generate } = handler();

		const { response, body } = await run(handle, event({ message: 'jailbreak please' }));

		expect(response.status).toBe(400);
		expect(body).toStrictEqual({
			success: false,
			code: 'FLAGGED',
			error: DEFAULT_CHAT_ERROR_MESSAGES.FLAGGED,
			flagged: true
		});
		expect(generate).not.toHaveBeenCalled();
	});

	it('given a hook throws, when posted, then it answers 503 CHAT_UNAVAILABLE without leaking the error', async () => {
		const { handle } = handler({
			generate: () => {
				throw new Error('provider key sk-123 leaked');
			}
		});

		const { response, body } = await run(handle, event({ message: 'hi' }));

		expect(response.status).toBe(503);
		expect(body).toStrictEqual({
			success: false,
			code: 'CHAT_UNAVAILABLE',
			error: DEFAULT_CHAT_ERROR_MESSAGES.CHAT_UNAVAILABLE
		});
		expect(JSON.stringify(body)).not.toContain('sk-123');
	});

	it('given a human check is required, when posted without proof, then it answers 403 HUMAN_CHECK_REQUIRED', async () => {
		const { handle } = handler({ session: { secret: 's' }, verifyHuman: () => true });

		const { response, body } = await run(handle, event({ message: 'hi' }));

		expect(response.status).toBe(403);
		expect(body).toMatchObject({ code: 'HUMAN_CHECK_REQUIRED' });
	});

	it('given no getContext, when posted, then the user id comes from locals.session and the client id from the client address', async () => {
		const checkAccess = vi.fn(() => ({ allow: true as const }));
		const { handle } = handler({ checkAccess });
		const locals = { session: { user: { id: 'user-5' } } };

		await run(handle, event({ message: 'hi' }, locals, '198.51.100.3'));
		await run(handle, event({ message: 'hi' }));

		expect(checkAccess).toHaveBeenNthCalledWith(1, {
			userId: 'user-5',
			clientId: '198.51.100.3',
			locals
		});
		expect(checkAccess).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({ userId: null, clientId: '192.0.2.1' })
		);
	});

	it('given a getClientAddress that throws, when posted, then the client id is null and the request proceeds', async () => {
		const checkAccess = vi.fn(() => ({ allow: true as const }));
		const { handle } = handler({ checkAccess });
		const e = {
			request: request(JSON.stringify({ message: 'hi' })),
			locals: {},
			getClientAddress: () => {
				throw new Error('no address');
			}
		} as unknown as HandlerEvent;

		const { response } = await run(handle, e);

		expect(response.status).toBe(200);
		expect(checkAccess).toHaveBeenCalledWith(
			expect.objectContaining({ userId: null, clientId: null })
		);
	});

	it('given a custom getContext, when posted, then the pipeline receives its context; when it throws, the answer is 503', async () => {
		const checkAccess = vi.fn(() => ({ allow: true as const }));
		const ctx = { userId: 'custom', clientId: 'c' };
		const ok = handler({ checkAccess, getContext: () => ctx });
		const broken = handler({
			getContext: () => {
				throw new Error('locals missing');
			}
		});

		await run(ok.handle, event({ message: 'hi' }));
		const { response, body } = await run(broken.handle, event({ message: 'hi' }));

		expect(checkAccess).toHaveBeenCalledWith(ctx);
		expect(response.status).toBe(503);
		expect(body).toMatchObject({ code: 'CHAT_UNAVAILABLE' });
		expect(broken.generate).not.toHaveBeenCalled();
	});

	it('given custom error messages, when a request fails, then the app wording replaces the default', async () => {
		const { handle } = handler({
			errorMessages: { EMPTY_MESSAGE: 'Type something first.' }
		});

		const { body } = await run(handle, event({ message: '   ' }));

		expect(body).toStrictEqual({
			success: false,
			code: 'EMPTY_MESSAGE',
			error: 'Type something first.'
		});
	});
});
