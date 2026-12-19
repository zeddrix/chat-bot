import { createAnthropicStreamReader } from './anthropic-stream.js';
import { ProviderError } from './errors.js';
import { parseRateLimitHeaders } from './keyring.js';
import { MAX_WIRE_TOOL_CALLS, parseArgumentsObject, readToolRequest, wireArguments } from './tool-wire.js';
export const DEFAULT_ANTHROPIC_MODEL = 'claude-opus-5-5';
const DEFAULT_MAX_TOKENS = 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_OUTPUT_CHARS = 64_000;
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';
const SDK_SPECIFIER = '@anthropic-ai/sdk';
function defaultLoadSdk() {
    return import(SDK_SPECIFIER);
}
function isClient(value) {
    const create = value?.beta?.messages
        ?.create;
    return typeof create === 'function';
}
function headersOf(value) {
    if (typeof value !== 'object' || value === null)
        return null;
    const candidate = value;
    if (typeof candidate.get === 'function')
        return value;
    const lower = new Map(Object.entries(value).map(([name, entry]) => [
        name.toLowerCase(),
        typeof entry === 'string' ? entry : null
    ]));
    return { get: (name) => lower.get(name.toLowerCase()) ?? null };
}
function wireTools(tools, strict) {
    return tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        input_schema: tool.parameters,
        ...(strict ? { strict: true } : {})
    }));
}
function wireRounds(rounds) {
    return rounds.flatMap((round) => [
        {
            role: 'assistant',
            content: [
                ...(round.text.trim() === '' ? [] : [{ type: 'text', text: round.text }]),
                ...round.calls.map((call) => ({
                    type: 'tool_use',
                    id: call.id,
                    name: call.name,
                    input: parseArgumentsObject(call.arguments)
                }))
            ]
        },
        {
            role: 'user',
            content: round.results.map((result, index) => ({
                type: 'tool_result',
                tool_use_id: round.calls[index].id,
                content: result.content,
                ...(result.isError === true ? { is_error: true } : {})
            }))
        }
    ]);
}
function readToolUses(blocks) {
    const calls = [];
    for (const block of blocks) {
        if (calls.length >= MAX_WIRE_TOOL_CALLS)
            break;
        const part = block;
        if (part?.type !== 'tool_use')
            continue;
        calls.push({
            id: typeof part.id === 'string' ? part.id : '',
            name: typeof part.name === 'string' ? part.name : '',
            arguments: typeof part.input === 'object' ? wireArguments(part.input) : ''
        });
    }
    return calls;
}
export function anthropic(options = {}) {
    const name = options.name ?? 'anthropic';
    const model = options.model ?? DEFAULT_ANTHROPIC_MODEL;
    const maxTokens = options.maxTokens ?? DEFAULT_MAX_TOKENS;
    const effort = options.effort ?? 'low';
    const fallbacks = options.fallbacks === undefined ? 'default' : options.fallbacks;
    const cacheSystem = options.cacheSystem ?? true;
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const now = options.now ?? Date.now;
    const staticTools = options.tools && options.tools.length > 0 ? options.tools : null;
    const strictTools = options.strictTools ?? false;
    if (typeof strictTools !== 'boolean')
        throw new TypeError('strictTools must be a boolean');
    if (typeof name !== 'string' || !name)
        throw new TypeError('name must be a non-empty string');
    if (typeof model !== 'string' || !model)
        throw new TypeError('model must be a non-empty string');
    if (!Number.isSafeInteger(maxTokens) || maxTokens <= 0) {
        throw new TypeError('maxTokens must be a positive integer');
    }
    if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        throw new TypeError('timeoutMs must be a positive number');
    }
    const firstByteTimeoutMs = options.firstByteTimeoutMs;
    const idleTimeoutMs = options.idleTimeoutMs;
    const maxOutputChars = options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
    for (const [label, value] of [
        ['firstByteTimeoutMs', firstByteTimeoutMs],
        ['idleTimeoutMs', idleTimeoutMs]
    ]) {
        if (value !== undefined &&
            (typeof value !== 'number' || !Number.isFinite(value) || value <= 0)) {
            throw new TypeError(`${label} must be a positive number`);
        }
    }
    if (!Number.isSafeInteger(maxOutputChars) || maxOutputChars <= 0) {
        throw new TypeError('maxOutputChars must be a positive integer');
    }
    let pending = options.client
        ? Promise.resolve(options.client)
        : null;
    function emit(event) {
        const sink = options.onEvent;
        if (!sink)
            return;
        try {
            void Promise.resolve(sink(event)).catch(() => undefined);
        }
        catch {
            return;
        }
    }
    async function build() {
        let sdk;
        try {
            sdk = await (options.loadSdk ?? defaultLoadSdk)();
        }
        catch (cause) {
            throw new ProviderError('SDK_MISSING', name, { cause });
        }
        const holder = sdk;
        const Client = holder?.default ?? holder?.Anthropic;
        if (typeof Client !== 'function')
            throw new ProviderError('SDK_MISSING', name);
        let client;
        try {
            client = new Client(options.apiKey ? { apiKey: options.apiKey } : {});
        }
        catch (cause) {
            throw new ProviderError('SDK_MISSING', name, { cause });
        }
        if (!isClient(client))
            throw new ProviderError('SDK_MISSING', name);
        return client;
    }
    function getClient() {
        if (!pending) {
            const loading = build();
            pending = loading;
            loading.catch(() => {
                if (pending === loading)
                    pending = null;
            });
        }
        return pending;
    }
    function classify(error, signal) {
        const detail = typeof error === 'object' && error !== null ? error : {};
        const status = typeof detail.status === 'number' ? detail.status : undefined;
        const errorName = typeof detail.name === 'string' ? detail.name : '';
        let code = 'UNAVAILABLE';
        let outcome = 'unavailable';
        let retryAfterMs;
        if (errorName === 'APIUserAbortError' || signal?.aborted) {
            code = 'ABORTED';
            outcome = 'aborted';
        }
        else if (errorName === 'APIConnectionTimeoutError') {
            code = 'TIMEOUT';
            outcome = 'timeout';
        }
        else if (status === 429) {
            code = 'RATE_LIMITED';
            outcome = 'rate_limited';
            const headers = headersOf(detail.headers);
            retryAfterMs = headers ? parseRateLimitHeaders(headers, now()).retryAfterMs : undefined;
        }
        else if (status === 401 || status === 403) {
            code = 'UNAUTHORIZED';
            outcome = 'unauthorized';
        }
        else if (status === 400 || status === 413 || status === 422) {
            code = 'BAD_REQUEST';
            outcome = 'bad_request';
        }
        return { code, outcome, status, retryAfterMs };
    }
    function buildParams(request, requested, rounds) {
        const tools = staticTools || requested
            ? [...(staticTools ?? []), ...(requested ? wireTools(requested, strictTools) : [])]
            : null;
        return {
            model,
            max_tokens: request.maxTokens ?? maxTokens,
            output_config: { effort },
            ...(fallbacks !== null ? { betas: [FALLBACK_BETA], fallbacks } : {}),
            ...(request.system
                ? {
                    system: [
                        {
                            type: 'text',
                            text: request.system,
                            ...(cacheSystem ? { cache_control: { type: 'ephemeral' } } : {})
                        }
                    ]
                }
                : {}),
            ...(tools
                ? { tools, tool_choice: { type: request.toolChoice === 'none' ? 'none' : 'auto' } }
                : {}),
            messages: rounds.length > 0 ? [...request.messages, ...wireRounds(rounds)] : request.messages
        };
    }
    async function generate(request) {
        const signal = request.signal;
        if (signal?.aborted)
            throw new ProviderError('ABORTED', name);
        const toolRequest = readToolRequest(request);
        if (toolRequest === 'invalid')
            throw new ProviderError('BAD_REQUEST', name);
        const requested = toolRequest?.tools ?? null;
        const rounds = toolRequest?.rounds ?? [];
        const client = await getClient();
        const params = buildParams(request, requested, rounds);
        const started = now();
        let message;
        try {
            message = (await client.beta.messages.create(params, {
                timeout: timeoutMs,
                ...(signal ? { signal } : {})
            }));
        }
        catch (cause) {
            const failure = classify(cause, signal);
            emit({
                kind: 'attempt',
                provider: name,
                model,
                outcome: failure.outcome,
                durationMs: now() - started,
                ...(failure.status !== undefined ? { status: failure.status } : {})
            });
            throw new ProviderError(failure.code, name, {
                status: failure.status,
                retryAfterMs: failure.retryAfterMs,
                cause
            });
        }
        const durationMs = now() - started;
        const usage = (message.usage ?? {});
        const inputTokens = typeof usage.input_tokens === 'number' ? usage.input_tokens : undefined;
        const outputTokens = typeof usage.output_tokens === 'number' ? usage.output_tokens : undefined;
        if (message.stop_reason === 'refusal') {
            const details = message.stop_details;
            const category = typeof details?.category === 'string' ? details.category : undefined;
            emit({
                kind: 'attempt',
                provider: name,
                model,
                outcome: 'refused',
                durationMs,
                ...(category !== undefined ? { category } : {})
            });
            throw new ProviderError('REFUSED', name, { category });
        }
        const blocks = Array.isArray(message.content) ? message.content : [];
        const text = blocks
            .map((block) => {
            const part = block;
            return part?.type === 'text' && typeof part.text === 'string' ? part.text : '';
        })
            .join('');
        const toolCalls = requested && message.stop_reason === 'tool_use' ? readToolUses(blocks) : [];
        const served = typeof message.model === 'string' && message.model ? message.model : model;
        if (text.trim() === '' && toolCalls.length === 0) {
            emit({ kind: 'attempt', provider: name, model, outcome: 'unavailable', durationMs });
            throw new ProviderError('UNAVAILABLE', name);
        }
        emit({
            kind: 'attempt',
            provider: name,
            model,
            outcome: 'ok',
            durationMs,
            ...(served !== model ? { servedBy: served } : {}),
            ...(inputTokens !== undefined ? { inputTokens } : {}),
            ...(outputTokens !== undefined ? { outputTokens } : {})
        });
        return {
            text,
            provider: name,
            model: served,
            ...(toolCalls.length > 0 ? { toolCalls } : {}),
            ...(inputTokens !== undefined ? { inputTokens } : {}),
            ...(outputTokens !== undefined ? { outputTokens } : {})
        };
    }
    function iteratorOf(value) {
        if (typeof value !== 'object' || value === null)
            return null;
        const factory = value[Symbol.asyncIterator];
        if (typeof factory !== 'function')
            return null;
        try {
            const made = factory.call(value);
            return typeof made === 'object' &&
                made !== null &&
                typeof made.next === 'function'
                ? made
                : null;
        }
        catch {
            return null;
        }
    }
    function dispose(target) {
        if (!target || typeof target.return !== 'function')
            return;
        try {
            void Promise.resolve(target.return()).catch(() => undefined);
        }
        catch {
            return;
        }
    }
    async function* attemptStream(client, params, withTools, signal) {
        const started = now();
        const controller = new AbortController();
        let timedOut = false;
        let phase;
        let closed = false;
        let reported = false;
        let malformed = 0;
        let iterator = null;
        let idleTimer;
        let firstTimer;
        function until(pending) {
            pending.catch(() => undefined);
            if (controller.signal.aborted)
                return Promise.resolve('stopped');
            return new Promise((resolve, reject) => {
                const onStop = () => resolve('stopped');
                controller.signal.addEventListener('abort', onStop, { once: true });
                pending.then((value) => {
                    controller.signal.removeEventListener('abort', onStop);
                    resolve(value);
                }, (error) => {
                    controller.signal.removeEventListener('abort', onStop);
                    reject(error);
                });
            });
        }
        function interrupted() {
            return timedOut || signal?.aborted === true;
        }
        function close() {
            if (closed)
                return;
            closed = true;
            clearTimeout(totalTimer);
            clearTimeout(firstTimer);
            clearTimeout(idleTimer);
            signal?.removeEventListener('abort', onCaller);
            controller.abort();
            dispose(iterator);
        }
        function trip(reason) {
            if (closed)
                return;
            timedOut = true;
            phase ??= reason;
            close();
        }
        function onCaller() {
            close();
        }
        const totalTimer = setTimeout(() => trip('total'), timeoutMs);
        if (firstByteTimeoutMs !== undefined) {
            firstTimer = setTimeout(() => trip('first_chunk'), firstByteTimeoutMs);
        }
        signal?.addEventListener('abort', onCaller, { once: true });
        if (signal?.aborted)
            close();
        function report(outcome, extra = {}) {
            if (reported)
                return;
            reported = true;
            emit({
                kind: 'attempt',
                provider: name,
                model,
                outcome,
                durationMs: now() - started,
                streamed: true,
                ...extra,
                ...(malformed > 0 ? { malformedChunks: malformed } : {})
            });
        }
        function fail(code, outcome, details = {}) {
            report(outcome, {
                ...(details.status !== undefined ? { status: details.status } : {}),
                ...(details.category !== undefined ? { category: details.category } : {}),
                ...(details.phase !== undefined ? { phase: details.phase } : {})
            });
            return new ProviderError(code, name, {
                status: details.status,
                retryAfterMs: details.retryAfterMs,
                category: details.category,
                cause: details.cause
            });
        }
        function interruption(cause) {
            if (signal?.aborted)
                return fail('ABORTED', 'aborted', { cause });
            return fail('TIMEOUT', 'timeout', { cause, ...(phase ? { phase } : {}) });
        }
        function streamFailure(errorType) {
            const category = 'stream_error';
            if (errorType === 'rate_limit_error')
                return fail('RATE_LIMITED', 'rate_limited', { category });
            if (errorType === 'authentication_error' || errorType === 'permission_error') {
                return fail('UNAUTHORIZED', 'unauthorized', { category });
            }
            if (errorType === 'invalid_request_error')
                return fail('BAD_REQUEST', 'bad_request', { category });
            return fail('UNAVAILABLE', 'unavailable', { category });
        }
        try {
            let created;
            const pending = Promise.resolve().then(() => client.beta.messages.create(params, { timeout: timeoutMs, signal: controller.signal }));
            try {
                const first = await until(pending);
                if (first === 'stopped') {
                    void pending.then((late) => dispose(iteratorOf(late)), () => undefined);
                    throw interruption();
                }
                created = first;
            }
            catch (cause) {
                if (cause instanceof ProviderError)
                    throw cause;
                if (interrupted())
                    throw interruption(cause);
                const failure = classify(cause, signal);
                throw fail(failure.code, failure.outcome, {
                    status: failure.status,
                    retryAfterMs: failure.retryAfterMs,
                    cause
                });
            }
            if (interrupted()) {
                dispose(iteratorOf(created));
                throw interruption();
            }
            iterator = iteratorOf(created);
            if (!iterator)
                throw fail('UNAVAILABLE', 'unavailable', { category: 'no_body' });
            const state = createAnthropicStreamReader({ withTools, maxOutputChars });
            let sawFirst = false;
            let sawText = false;
            for (;;) {
                if (idleTimeoutMs !== undefined) {
                    idleTimer = setTimeout(() => trip('idle'), idleTimeoutMs);
                }
                let next;
                try {
                    next = await until(iterator.next());
                }
                catch (cause) {
                    clearTimeout(idleTimer);
                    if (interrupted())
                        throw interruption(cause);
                    const failure = classify(cause, signal);
                    throw fail(failure.code, failure.outcome, {
                        status: failure.status,
                        retryAfterMs: failure.retryAfterMs,
                        cause,
                        ...(failure.code === 'UNAVAILABLE' && failure.status === undefined
                            ? { category: 'read_error' }
                            : {})
                    });
                }
                clearTimeout(idleTimer);
                if (next === 'stopped' || interrupted())
                    throw interruption();
                if (next.done)
                    break;
                const step = state.push(next.value);
                malformed = state.malformed;
                if (step.failed)
                    throw streamFailure(step.errorType);
                if (step.overLimit)
                    throw fail('UNAVAILABLE', 'unavailable', { category: 'output_limit' });
                if (step.parsed && !sawFirst) {
                    sawFirst = true;
                    clearTimeout(firstTimer);
                }
                if (step.text !== '') {
                    if (step.text.trim() !== '')
                        sawText = true;
                    yield { type: 'delta', text: step.text };
                    if (interrupted())
                        throw interruption();
                }
                if (step.done)
                    break;
            }
            const summary = state.summary();
            malformed = summary.malformed;
            if (!summary.finished)
                throw fail('UNAVAILABLE', 'unavailable', { category: 'truncated' });
            if (summary.stopReason === 'refusal') {
                throw fail('REFUSED', 'refused', {
                    ...(summary.refusalCategory !== undefined ? { category: summary.refusalCategory } : {})
                });
            }
            const toolCalls = withTools && summary.stopReason === 'tool_use' ? summary.toolCalls : [];
            if (!sawText && toolCalls.length === 0) {
                throw fail('UNAVAILABLE', 'unavailable', { category: 'empty' });
            }
            const served = summary.model ?? model;
            report('ok', {
                ...(served !== model ? { servedBy: served } : {}),
                ...(summary.inputTokens !== undefined ? { inputTokens: summary.inputTokens } : {}),
                ...(summary.outputTokens !== undefined ? { outputTokens: summary.outputTokens } : {})
            });
            close();
            if (toolCalls.length > 0)
                yield { type: 'tool_calls', calls: toolCalls };
            if (summary.inputTokens !== undefined || summary.outputTokens !== undefined) {
                yield {
                    type: 'usage',
                    ...(summary.inputTokens !== undefined ? { inputTokens: summary.inputTokens } : {}),
                    ...(summary.outputTokens !== undefined ? { outputTokens: summary.outputTokens } : {})
                };
            }
            yield { type: 'done', provider: name, model: served };
        }
        finally {
            close();
            if (!reported) {
                if (timedOut)
                    report('timeout', phase ? { phase } : {});
                else
                    report('aborted');
            }
        }
    }
    async function* stream(request) {
        const signal = request.signal;
        if (signal?.aborted)
            throw new ProviderError('ABORTED', name);
        const toolRequest = readToolRequest(request);
        if (toolRequest === 'invalid')
            throw new ProviderError('BAD_REQUEST', name);
        const requested = toolRequest?.tools ?? null;
        const rounds = toolRequest?.rounds ?? [];
        const client = await getClient();
        if (signal?.aborted)
            throw new ProviderError('ABORTED', name);
        const params = { ...buildParams(request, requested, rounds), stream: true };
        yield* attemptStream(client, params, requested !== null, signal);
    }
    return { name, generate, stream };
}
