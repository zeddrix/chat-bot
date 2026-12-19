import { createChatPipeline } from '../core/pipeline.js';
import { MAX_SSE_HEARTBEAT_MS, SSE_RESPONSE_HEADERS, acceptsEventStream, createSseStream } from './sse.js';
export const DEFAULT_CHAT_ERROR_MESSAGES = {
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
const STATUS = {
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
export function chatErrorStatus(code, reason = undefined) {
    if (code === 'ACCESS_DENIED' && (reason === 'cooldown' || reason === 'warmup'))
        return 429;
    return STATUS[code];
}
function jsonResponse(body, status, retryAfterMs) {
    const headers = { 'content-type': 'application/json' };
    if (retryAfterMs !== undefined)
        headers['retry-after'] = String(Math.ceil(retryAfterMs / 1000));
    return new Response(JSON.stringify(body), { status, headers });
}
function defaultContext(event) {
    const locals = event.locals;
    const id = locals?.session?.user?.id;
    let clientId = null;
    try {
        clientId = event.getClientAddress();
    }
    catch {
        clientId = null;
    }
    return { userId: typeof id === 'string' ? id : null, clientId, locals: event.locals };
}
function checkSseOptions(sse) {
    if (sse === undefined)
        return;
    if (typeof sse !== 'object' || sse === null || Array.isArray(sse)) {
        throw new TypeError('sse must be an object');
    }
    const { heartbeatMs, timers } = sse;
    if (heartbeatMs !== undefined &&
        (!Number.isSafeInteger(heartbeatMs) || heartbeatMs < 0 || heartbeatMs > MAX_SSE_HEARTBEAT_MS)) {
        throw new TypeError('sse.heartbeatMs must be an integer from 0 to 2147483647');
    }
    if (timers !== undefined &&
        (typeof timers?.setInterval !== 'function' || typeof timers.clearInterval !== 'function')) {
        throw new TypeError('sse.timers needs setInterval and clearInterval functions');
    }
}
function successBody(result) {
    return {
        success: true,
        message: result.reply,
        ...(result.sources ? { sources: result.sources } : {}),
        ...(result.remaining !== undefined ? { remaining: result.remaining } : {}),
        ...(result.sessionToken ? { sessionToken: result.sessionToken } : {}),
        ...(result.turns ? { turns: result.turns } : {})
    };
}
export function createSvelteKitChatHandler(config) {
    checkSseOptions(config.sse);
    const pipeline = createChatPipeline(config);
    const messages = { ...DEFAULT_CHAT_ERROR_MESSAGES, ...config.errorMessages };
    function statusOf(failure) {
        return config.statusFor?.(failure) ?? chatErrorStatus(failure.code, failure.reason);
    }
    function failureBody(failure, withDetail) {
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
    function failureResponse(failure) {
        return jsonResponse(failureBody(failure, true), statusOf(failure), failure.retryAfterMs);
    }
    const unavailableFailure = {
        ok: false,
        code: 'CHAT_UNAVAILABLE',
        stage: 'generate'
    };
    const unavailableFrame = {
        name: 'error',
        data: {
            ...failureBody(unavailableFailure, false),
            status: chatErrorStatus('CHAT_UNAVAILABLE')
        },
        last: true
    };
    function wire(event) {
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
                const failure = { ...event, ok: false };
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
    async function eventStreamResponse(request, ctx) {
        const iterator = pipeline.stream(request, ctx);
        let first;
        try {
            first = await iterator.next();
        }
        catch {
            return failureResponse(unavailableFailure);
        }
        if (first.done)
            return failureResponse(unavailableFailure);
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
        let body;
        try {
            body = await event.request.json();
        }
        catch {
            return failureResponse({ ok: false, code: 'INVALID_BODY', stage: 'parse' });
        }
        let ctx;
        try {
            ctx = await (config.getContext ?? defaultContext)(event);
        }
        catch {
            return failureResponse({ ok: false, code: 'CHAT_UNAVAILABLE', stage: 'parse' });
        }
        const signal = event.request.signal;
        const request = { body, ...(signal ? { signal } : {}) };
        if (acceptsEventStream(event.request))
            return eventStreamResponse(request, ctx);
        const result = await pipeline.handle(request, ctx);
        if (!result.ok)
            return failureResponse(result);
        return jsonResponse(successBody(result), 200);
    };
}
