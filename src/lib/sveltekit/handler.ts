import type { RequestEvent, RequestHandler } from '@sveltejs/kit';
import { createChatPipeline } from '../core/pipeline.js';
import type {
	AccessDenialReason,
	ChatContext,
	ChatErrorCode,
	ChatPipelineConfig,
	ChatPipelineFailure,
	ChatPipelineSuccess,
	ChatStreamEvent
} from '../core/types.js';
import {
	MAX_SSE_HEARTBEAT_MS,
	SSE_RESPONSE_HEADERS,
	acceptsEventStream,
	createSseStream
} from './sse.js';
import type { SseFrame, SvelteKitSseOptions } from './sse.js';

export interface SvelteKitChatHandlerConfig extends ChatPipelineConfig {
	getContext?(event: RequestEvent): ChatContext | Promise<ChatContext>;
	errorMessages?: Partial<Record<ChatErrorCode, string>>;
	statusFor?(failure: ChatPipelineFailure): number | undefined;
	sse?: SvelteKitSseOptions;
}

export const DEFAULT_CHAT_ERROR_MESSAGES: Record<ChatErrorCode, string> = {
	INVALID_BODY: 'Invalid request body.',
	INVALID_MESSAGE: 'Please enter a message.',
	EMPTY_MESSAGE: 'Please enter a message.',
	MESSAGE_TOO_LONG: 'Your message is too long.',
	INVALID_HISTORY: 'Invalid conversation history.',
	ACCESS_DENIED: 'You do not have access to support chat.',
	HUMAN_CHECK_REQUIRED: 'Please complete the human check.',
	HUMAN_CHECK_FAILED: 'The human check failed. Please try again.',
	RATE_LIMITED: 'Rate limit exceeded. Please try again later.',
	BUDGET_EXHAUSTED: 'Support chat is not available at the moment. Please try again later.',
	FLAGGED: 'I can only help with questions about this service.',
	CHAT_UNAVAILABLE: 'Support chat is not available at the moment. Please try again later.'
};

const STATUS: Record<ChatErrorCode, number> = {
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

export function chatErrorStatus(
	code: ChatErrorCode,
	reason: AccessDenialReason | undefined = undefined
): number {
	if (code === 'ACCESS_DENIED' && (reason === 'cooldown' || reason === 'warmup')) return 429;
	return STATUS[code];
}

function jsonResponse(body: unknown, status: number, retryAfterMs?: number): Response {
	const headers: Record<string, string> = { 'content-type': 'application/json' };
	if (retryAfterMs !== undefined) headers['retry-after'] = String(Math.ceil(retryAfterMs / 1000));
	return new Response(JSON.stringify(body), { status, headers });
}

function defaultContext(event: RequestEvent): ChatContext {
	const locals = event.locals as { session?: { user?: { id?: unknown } } } | undefined;
	const id = locals?.session?.user?.id;
	let clientId: string | null = null;
	try {
		clientId = event.getClientAddress();
	} catch {
		clientId = null;
	}
	return { userId: typeof id === 'string' ? id : null, clientId, locals: event.locals };
}

function checkSseOptions(sse: unknown): void {
	if (sse === undefined) return;
	if (typeof sse !== 'object' || sse === null || Array.isArray(sse)) {
		throw new TypeError('sse must be an object');
	}
	const { heartbeatMs, timers } = sse as SvelteKitSseOptions;
	if (
		heartbeatMs !== undefined &&
		(!Number.isSafeInteger(heartbeatMs) || heartbeatMs < 0 || heartbeatMs > MAX_SSE_HEARTBEAT_MS)
	) {
		throw new TypeError('sse.heartbeatMs must be an integer from 0 to 2147483647');
	}
	if (
		timers !== undefined &&
		(typeof timers?.setInterval !== 'function' || typeof timers.clearInterval !== 'function')
	) {
		throw new TypeError('sse.timers needs setInterval and clearInterval functions');
	}
}

function successBody(
	result: Pick<ChatPipelineSuccess, 'reply' | 'sources' | 'remaining' | 'sessionToken' | 'turns'>
): Record<string, unknown> {
	return {
		success: true,
		message: result.reply,
		...(result.sources ? { sources: result.sources } : {}),
		...(result.remaining !== undefined ? { remaining: result.remaining } : {}),
		...(result.sessionToken ? { sessionToken: result.sessionToken } : {}),
		...(result.turns ? { turns: result.turns } : {})
	};
}

export function createSvelteKitChatHandler(config: SvelteKitChatHandlerConfig): RequestHandler {
	checkSseOptions(config.sse);
	const pipeline = createChatPipeline(config);
	const messages = { ...DEFAULT_CHAT_ERROR_MESSAGES, ...config.errorMessages };

	function statusOf(failure: ChatPipelineFailure): number {
		return config.statusFor?.(failure) ?? chatErrorStatus(failure.code, failure.reason);
	}

	function failureBody(failure: ChatPipelineFailure, withDetail: boolean): Record<string, unknown> {
		return {
			success: false,
			code: failure.code,
			error: messages[failure.code],
			...(failure.reason ? { reason: failure.reason } : {}),
			...(withDetail && failure.detail !== undefined ? { detail: failure.detail } : {}),
			...(failure.limiter ? { limiter: failure.limiter } : {}),
			...(failure.remaining !== undefined ? { remaining: failure.remaining } : {}),
			...(failure.retryAfterMs !== undefined ? { retryAfterMs: failure.retryAfterMs } : {}),
			...(failure.code === 'FLAGGED' ? { flagged: true } : {}),
			...(failure.sessionToken ? { sessionToken: failure.sessionToken } : {})
		};
	}

	function failureResponse(failure: ChatPipelineFailure): Response {
		return jsonResponse(failureBody(failure, true), statusOf(failure), failure.retryAfterMs);
	}

	const unavailableFailure: ChatPipelineFailure = {
		ok: false,
		code: 'CHAT_UNAVAILABLE',
		stage: 'generate'
	};

	const unavailableFrame: SseFrame = {
		name: 'error',
		data: {
			...failureBody(unavailableFailure, false),
			status: chatErrorStatus('CHAT_UNAVAILABLE')
		},
		last: true
	};

	function wire(event: ChatStreamEvent): SseFrame | undefined {
		switch (event.type) {
			case 'meta':
				return {
					name: 'meta',
					data: {
						...(event.sessionToken ? { sessionToken: event.sessionToken } : {}),
						...(event.remaining !== undefined ? { remaining: event.remaining } : {})
					},
					last: false
				};
			case 'delta':
				return { name: 'delta', data: { text: event.text }, last: false };
			case 'tool':
				return {
					name: 'tool',
					data: {
						name: event.name,
						ok: event.ok,
						...(event.code !== undefined ? { code: event.code } : {})
					},
					last: false
				};
			case 'sources':
				return { name: 'sources', data: { sources: event.sources }, last: false };
			case 'done':
				return { name: 'done', data: successBody(event), last: true };
			case 'error': {
				const failure: ChatPipelineFailure = { ...event, ok: false };
				return {
					name: 'error',
					data: { ...failureBody(failure, false), status: statusOf(failure) },
					last: true
				};
			}
			default:
				return undefined;
		}
	}

	async function eventStreamResponse(
		request: { body: unknown; signal?: AbortSignal },
		ctx: ChatContext
	): Promise<Response> {
		const iterator = pipeline.stream(request, ctx);
		let first: IteratorResult<ChatStreamEvent>;
		try {
			first = await iterator.next();
		} catch {
			return failureResponse(unavailableFailure);
		}
		if (first.done) return failureResponse(unavailableFailure);
		if (first.value.type === 'error') {
			void iterator.return?.();
			return failureResponse({ ...first.value, ok: false });
		}
		const body = createSseStream({
			first: first.value,
			iterator,
			wire,
			unavailable: unavailableFrame,
			...(config.sse?.heartbeatMs !== undefined ? { heartbeatMs: config.sse.heartbeatMs } : {}),
			...(config.sse?.timers ? { timers: config.sse.timers } : {}),
			...(request.signal ? { signal: request.signal } : {})
		});
		return new Response(body, { status: 200, headers: SSE_RESPONSE_HEADERS });
	}

	return async (event) => {
		let body: unknown;
		try {
			body = await event.request.json();
		} catch {
			return failureResponse({ ok: false, code: 'INVALID_BODY', stage: 'parse' });
		}
		let ctx: ChatContext;
		try {
			ctx = await (config.getContext ?? defaultContext)(event);
		} catch {
			return failureResponse({ ok: false, code: 'CHAT_UNAVAILABLE', stage: 'parse' });
		}
		const signal = event.request.signal;
		const request = { body, ...(signal ? { signal } : {}) };
		if (acceptsEventStream(event.request)) return eventStreamResponse(request, ctx);
		const result = await pipeline.handle(request, ctx);
		if (!result.ok) return failureResponse(result);
		return jsonResponse(successBody(result), 200);
	};
}
