export function generateWithProvider(provider, options = {}) {
    return async (input) => {
        const system = typeof options.system === 'function' ? await options.system(input) : options.system;
        const request = {
            messages: input.messages,
            ...(system ? { system } : {}),
            ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {})
        };
        const result = await provider.generate(request);
        return {
            text: result.text,
            ...(result.inputTokens !== undefined ? { inputTokens: result.inputTokens } : {}),
            ...(result.outputTokens !== undefined ? { outputTokens: result.outputTokens } : {})
        };
    };
}
