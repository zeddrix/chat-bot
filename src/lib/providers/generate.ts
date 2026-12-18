import type { GenerateInput, GenerateResult } from '../core/types.js';
import type { ChatProvider, ProviderGenerateOptions, ProviderRequest } from './types.js';

export function generateWithProvider(
	provider: ChatProvider,
	options: ProviderGenerateOptions = {}
): (input: GenerateInput) => Promise<GenerateResult> {
	return async (input) => {
		const system =
			typeof options.system === 'function' ? await options.system(input) : options.system;
		const request: ProviderRequest = {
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
