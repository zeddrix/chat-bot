import { streamOf } from './stream-fallback.js';
async function buildRequest(options, input) {
    const system = typeof options.system === 'function' ? await options.system(input) : options.system;
    return {
        messages: input.messages,
        ...(system ? { system } : {}),
        ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
        ...(input.signal ? { signal: input.signal } : {})
    };
}
function bind(provider, input) {
    return typeof provider.forContext === 'function' ? provider.forContext(input.ctx) : provider;
}
export function generateWithProvider(provider, options = {}) {
    return async (input) => {
        const request = await buildRequest(options, input);
        const result = await bind(provider, input).generate(request);
        return {
            text: result.text,
            ...(result.inputTokens !== undefined ? { inputTokens: result.inputTokens } : {}),
            ...(result.outputTokens !== undefined ? { outputTokens: result.outputTokens } : {}),
            ...(result.requests !== undefined ? { requests: result.requests } : {})
        };
    };
}
export function generateWithProviderStream(provider, options = {}) {
    return async function* (input) {
        const request = await buildRequest(options, input);
        yield* streamOf(bind(provider, input), request);
    };
}
