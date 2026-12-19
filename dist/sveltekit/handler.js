import { createChatPipeline } from '../core/pipeline.js';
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
export function createSvelteKitChatHandler(config) {
    const pipeline = createChatPipeline(config);
    const messages = { ...DEFAULT_CHAT_ERROR_MESSAGES, ...config.errorMessages };
    function failureResponse(failure) {
        const status = config.statusFor?.(failure) ?? chatErrorStatus(failure.code, failure.reason);
        const body = {
            success: false,
            code: failure.code,
            error: messages[failure.code],
            ...(failure.reason ? { reason: failure.reason } : {}),
            ...(failure.detail !== undefined ? { detail: failure.detail } : {}),
            ...(failure.limiter ? { limiter: failure.limiter } : {}),
            ...(failure.remaining !== undefined ? { remaining: failure.remaining } : {}),
            ...(failure.retryAfterMs !== undefined ? { retryAfterMs: failure.retryAfterMs } : {}),
            ...(failure.code === 'FLAGGED' ? { flagged: true } : {}),
            ...(failure.sessionToken ? { sessionToken: failure.sessionToken } : {})
        };
        return jsonResponse(body, status, failure.retryAfterMs);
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
        const result = await pipeline.handle({ body, ...(signal ? { signal } : {}) }, ctx);
        if (!result.ok)
            return failureResponse(result);
        return jsonResponse({
            success: true,
            message: result.reply,
            ...(result.sources ? { sources: result.sources } : {}),
            ...(result.remaining !== undefined ? { remaining: result.remaining } : {}),
            ...(result.sessionToken ? { sessionToken: result.sessionToken } : {}),
            ...(result.turns ? { turns: result.turns } : {})
        }, 200);
    };
}
