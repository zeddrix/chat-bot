import { writable } from 'svelte/store';
import { readWireEvents } from './reader.js';
import { StreamProtocolError, readDonePayload, readErrorPayload } from './wire.js';
const DEFAULT_MAX_HISTORY_MESSAGES = 20;
const DEFAULT_MAX_SIGNED_TURNS = 20;
const FALLBACK_MESSAGE = 'Something went wrong.';
const DEFAULT_MESSAGES = {
    SEND_FAILED: 'Failed to send message. Please try again.',
    STREAM_INTERRUPTED: 'The reply was interrupted. Please try again.'
};
const GATE_KINDS = {
    INVALID_BODY: 'invalid',
    INVALID_MESSAGE: 'invalid',
    EMPTY_MESSAGE: 'invalid',
    MESSAGE_TOO_LONG: 'invalid',
    INVALID_HISTORY: 'invalid',
    ACCESS_DENIED: 'access',
    HUMAN_CHECK_REQUIRED: 'human-check',
    HUMAN_CHECK_FAILED: 'human-check',
    RATE_LIMITED: 'rate-limit',
    BUDGET_EXHAUSTED: 'budget',
    FLAGGED: 'flagged',
    CHAT_UNAVAILABLE: 'unavailable'
};
function isChatErrorCode(value) {
    return value !== undefined && Object.hasOwn(GATE_KINDS, value);
}
function ignore() {
    return;
}
function defaultId() {
    return `${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
}
function withoutMessage(messages, id) {
    return id === null ? messages : messages.filter((message) => message.id !== id);
}
export function createStreamChatStore(config) {
    const now = config.now ?? Date.now;
    const createId = config.createId ?? defaultId;
    const send = config.fetch ?? ((input, init) => fetch(input, init));
    const maxHistoryMessages = config.maxHistoryMessages ?? DEFAULT_MAX_HISTORY_MESSAGES;
    const maxSignedTurns = config.maxSignedTurns ?? DEFAULT_MAX_SIGNED_TURNS;
    const { subscribe, update } = writable({
        isOpen: false,
        messages: [],
        phase: 'idle',
        isLoading: false,
        error: null,
        gate: null,
        remaining: null,
        announcement: '',
        canRetry: false,
        hasSession: false
    });
    let current = null;
    let destroyed = false;
    let pending = null;
    let sessionToken = null;
    let signedTurns = [];
    let humanProof;
    function isCurrent(run) {
        return !destroyed && current === run;
    }
    function wording(code, serverText) {
        return serverText ?? config.errorMessages?.[code] ?? DEFAULT_MESSAGES[code] ?? FALLBACK_MESSAGE;
    }
    function setSession(token) {
        if (token === undefined)
            return;
        sessionToken = token;
    }
    function historyFor(messages) {
        if (sessionToken !== null)
            return signedTurns.slice(-maxSignedTurns);
        return messages
            .filter((message) => message.streaming !== true && message.content !== '')
            .slice(-maxHistoryMessages)
            .map((message) => ({ role: message.role, content: message.content }));
    }
    function gateOf(error) {
        if (!isChatErrorCode(error.code))
            return null;
        return {
            kind: GATE_KINDS[error.code],
            code: error.code,
            failed: error.code === 'HUMAN_CHECK_FAILED',
            ...(error.reason !== undefined ? { reason: error.reason } : {}),
            ...(error.limiter !== undefined ? { limiter: error.limiter } : {}),
            ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
            ...(error.retryAt !== undefined ? { retryAt: error.retryAt } : {})
        };
    }
    function errorOf(failure, status) {
        const known = isChatErrorCode(failure.code);
        const code = isChatErrorCode(failure.code) ? failure.code : 'SEND_FAILED';
        return {
            code,
            message: known ? wording(code, failure.error) : (failure.error ?? FALLBACK_MESSAGE),
            ...(status !== undefined ? { status } : {}),
            ...(failure.reason !== undefined ? { reason: failure.reason } : {}),
            ...(failure.limiter !== undefined ? { limiter: failure.limiter } : {}),
            ...(failure.retryAfterMs !== undefined
                ? { retryAfterMs: failure.retryAfterMs, retryAt: now() + failure.retryAfterMs }
                : {}),
            ...(failure.flagged === true ? { flagged: true } : {})
        };
    }
    function stop(run, error, failure) {
        if (!isCurrent(run))
            return;
        current = null;
        if (failure) {
            setSession(failure.sessionToken);
            humanProof = undefined;
        }
        const gate = gateOf(error);
        update((state) => ({
            ...state,
            messages: withoutMessage(state.messages, run.assistantId),
            phase: 'idle',
            isLoading: false,
            error,
            gate,
            remaining: failure?.remaining ?? state.remaining,
            announcement: error.message,
            canRetry: pending !== null,
            hasSession: sessionToken !== null
        }));
    }
    function interrupted(run, code) {
        stop(run, { code, message: wording(code) });
    }
    function complete(run, done) {
        if (!isCurrent(run))
            return;
        current = null;
        pending = null;
        humanProof = undefined;
        setSession(done.sessionToken);
        if (done.turns && sessionToken !== null) {
            signedTurns = [...signedTurns, ...done.turns].slice(-maxSignedTurns);
        }
        const assistantId = run.assistantId ?? createId();
        update((state) => {
            const existing = state.messages.find((message) => message.id === assistantId);
            const finished = {
                id: assistantId,
                role: 'assistant',
                content: done.message,
                timestamp: existing?.timestamp ?? new Date(now()),
                streaming: false,
                ...(done.sources ? { sources: done.sources } : {}),
                ...(existing?.tools ? { tools: existing.tools } : {})
            };
            return {
                ...state,
                messages: existing
                    ? state.messages.map((message) => (message.id === assistantId ? finished : message))
                    : [...state.messages, finished],
                phase: 'idle',
                isLoading: false,
                error: null,
                gate: null,
                remaining: done.remaining ?? state.remaining,
                announcement: done.message,
                canRetry: false,
                hasSession: sessionToken !== null
            };
        });
    }
    function edit(run, change, patch = () => ({})) {
        if (!isCurrent(run))
            return;
        const created = run.assistantId === null;
        const id = run.assistantId ?? createId();
        run.assistantId = id;
        update((state) => {
            const base = created
                ? [
                    ...state.messages,
                    {
                        id,
                        role: 'assistant',
                        content: '',
                        timestamp: new Date(now()),
                        streaming: true
                    }
                ]
                : state.messages;
            return {
                ...state,
                messages: base.map((message) => (message.id === id ? change(message) : message)),
                phase: 'streaming',
                ...patch(state)
            };
        });
    }
    function handle(run, event) {
        switch (event.type) {
            case 'meta':
                setSession(event.sessionToken);
                edit(run, (message) => message, (state) => ({
                    remaining: event.remaining ?? state.remaining,
                    hasSession: sessionToken !== null
                }));
                return false;
            case 'delta':
                edit(run, (message) => ({ ...message, content: message.content + event.text }));
                return false;
            case 'tool':
                edit(run, (message) => ({
                    ...message,
                    tools: [
                        ...(message.tools ?? []),
                        {
                            name: event.name,
                            ok: event.ok,
                            ...(event.code !== undefined ? { code: event.code } : {})
                        }
                    ]
                }));
                return false;
            case 'sources':
                edit(run, (message) => ({ ...message, sources: event.sources }));
                return false;
            case 'done':
                complete(run, event);
                return true;
            default:
                stop(run, errorOf(event, event.status), event);
                return true;
        }
    }
    async function consume(run, body) {
        try {
            for await (const event of readWireEvents(body, run.controller.signal)) {
                if (!isCurrent(run))
                    return;
                if (handle(run, event))
                    return;
            }
        }
        catch (error) {
            interrupted(run, error instanceof StreamProtocolError ? 'SEND_FAILED' : 'STREAM_INTERRUPTED');
            return;
        }
        interrupted(run, 'STREAM_INTERRUPTED');
    }
    async function fromJson(run, response) {
        let payload;
        try {
            payload = await response.json();
        }
        catch {
            interrupted(run, 'SEND_FAILED');
            return;
        }
        if (!isCurrent(run))
            return;
        const done = response.ok ? readDonePayload(payload) : undefined;
        if (done) {
            complete(run, done);
            return;
        }
        const failure = readErrorPayload(payload);
        if (failure) {
            stop(run, errorOf(failure, response.status), failure);
            return;
        }
        interrupted(run, 'SEND_FAILED');
    }
    async function execute(run, body) {
        let response;
        try {
            response = await send(config.apiEndpoint, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Accept: 'text/event-stream',
                    ...config.headers
                },
                body: JSON.stringify(body),
                signal: run.controller.signal
            });
        }
        catch {
            interrupted(run, 'SEND_FAILED');
            return;
        }
        if (!isCurrent(run)) {
            response.body?.cancel().catch(ignore);
            return;
        }
        const type = (response.headers.get('content-type') ?? '').toLowerCase();
        if (type.includes('text/event-stream') && response.ok && response.body) {
            await consume(run, response.body);
            return;
        }
        if (type.includes('json')) {
            await fromJson(run, response);
            return;
        }
        response.body?.cancel().catch(ignore);
        interrupted(run, 'SEND_FAILED');
    }
    function begin(text, retryOf) {
        const previous = current;
        previous?.controller.abort();
        const run = {
            controller: new AbortController(),
            text,
            userId: retryOf ?? createId(),
            assistantId: null
        };
        current = run;
        pending = { userId: run.userId, text };
        let body = {};
        update((state) => {
            const messages = withoutMessage(state.messages, previous?.assistantId ?? null);
            const at = retryOf === null ? -1 : messages.findIndex((message) => message.id === retryOf);
            const prior = at === -1 ? messages : messages.slice(0, at);
            body = {
                message: text,
                history: historyFor(prior),
                ...(sessionToken !== null ? { sessionToken } : {}),
                ...(sessionToken === null && humanProof !== undefined ? { humanProof } : {})
            };
            const user = {
                id: run.userId,
                role: 'user',
                content: text,
                timestamp: new Date(now())
            };
            return {
                ...state,
                messages: at === -1 ? [...messages, user] : messages,
                phase: 'connecting',
                isLoading: true,
                error: null,
                gate: null,
                announcement: '',
                canRetry: false
            };
        });
        if (!isCurrent(run))
            return Promise.resolve();
        return execute(run, body);
    }
    function abortCurrent() {
        const run = current;
        current = null;
        run?.controller.abort();
        return run;
    }
    function sendMessage(content) {
        if (destroyed)
            return Promise.resolve();
        const text = content.trim();
        if (!text)
            return Promise.resolve();
        return begin(text, null);
    }
    function retry() {
        if (destroyed || current !== null || pending === null)
            return Promise.resolve();
        return begin(pending.text, pending.userId);
    }
    function submitHumanProof(proof) {
        if (destroyed || proof === undefined || proof === null || proof === '')
            return Promise.resolve();
        humanProof = proof;
        if (current !== null || pending === null)
            return Promise.resolve();
        return begin(pending.text, pending.userId);
    }
    function cancel() {
        const run = abortCurrent();
        if (!run || destroyed)
            return;
        update((state) => ({
            ...state,
            messages: withoutMessage(state.messages, run.assistantId),
            phase: 'idle',
            isLoading: false,
            announcement: '',
            canRetry: pending !== null
        }));
    }
    function clearMessages() {
        if (destroyed)
            return;
        abortCurrent();
        pending = null;
        signedTurns = [];
        update((state) => ({
            ...state,
            messages: [],
            phase: 'idle',
            isLoading: false,
            error: null,
            gate: null,
            announcement: '',
            canRetry: false
        }));
    }
    function clearError() {
        if (destroyed)
            return;
        update((state) => state.error === null && state.gate === null && state.announcement === ''
            ? state
            : { ...state, error: null, gate: null, announcement: '' });
    }
    function setOpen(change) {
        if (destroyed)
            return;
        update((state) => ({ ...state, isOpen: change(state.isOpen) }));
    }
    function destroy() {
        if (destroyed)
            return;
        cancel();
        destroyed = true;
    }
    return {
        subscribe,
        open: () => setOpen(() => true),
        close: () => setOpen(() => false),
        toggle: () => setOpen((open) => !open),
        sendMessage,
        retry,
        submitHumanProof,
        cancel,
        clearMessages,
        clearError,
        destroy
    };
}
