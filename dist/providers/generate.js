export function generateWithProvider(provider, options = {}) {
    return async (input) => {
        const system = typeof options.system === 'function' ? await options.system(input) : options.system;
        const request = {
            messages: input.messages,
            ...(system ? { system } : {}),
            ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
            ...(input.signal ? { signal: input.signal } : {})
        };
        const target = typeof provider.forContext === 'function' ? provider.forContext(input.ctx) : provider;
        const result = await target.generate(request);
        return {
            text: result.text,
            ...(result.inputTokens !== undefined ? { inputTokens: result.inputTokens } : {}),
            ...(result.outputTokens !== undefined ? { outputTokens: result.outputTokens } : {}),
            ...(result.requests !== undefined ? { requests: result.requests } : {})
        };
    };
}
