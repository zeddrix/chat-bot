import { ProviderError } from './errors.js';
import { parseRateLimitHeaders } from './keyring.js';
export const DEFAULT_ANTHROPIC_MODEL = 'claude-opus-5-5';
const DEFAULT_MAX_TOKENS = 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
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
export function anthropic(options = {}) {
    const name = options.name ?? 'anthropic';
    const model = options.model ?? DEFAULT_ANTHROPIC_MODEL;
    const maxTokens = options.maxTokens ?? DEFAULT_MAX_TOKENS;
    const effort = options.effort ?? 'low';
    const fallbacks = options.fallbacks === undefined ? 'default' : options.fallbacks;
    const cacheSystem = options.cacheSystem ?? true;
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const now = options.now ?? Date.now;
    const tools = options.tools && options.tools.length > 0 ? options.tools : null;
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
    async function generate(request) {
        const signal = request.signal;
        if (signal?.aborted)
            throw new ProviderError('ABORTED', name);
        const client = await getClient();
        const params = {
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
            ...(tools ? { tools, tool_choice: { type: 'auto' } } : {}),
            messages: request.messages
        };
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
        const served = typeof message.model === 'string' && message.model ? message.model : model;
        if (text.trim() === '') {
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
            ...(inputTokens !== undefined ? { inputTokens } : {}),
            ...(outputTokens !== undefined ? { outputTokens } : {})
        };
    }
    return { name, generate };
}
