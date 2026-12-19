import type { GenerateInput, GenerateResult } from '../core/types.js';
import { streamOf } from './stream-fallback.js';
import type {
	ChatProvider,
	ProviderGenerateOptions,
	ProviderRequest,
	ProviderStreamEvent
} from './types.js';

async function buildRequest(
	options: ProviderGenerateOptions,
	input: GenerateInput
): Promise<ProviderRequest> {
	const system =
		typeof options.system === 'function' ? await options.system(input) : options.system;
	return {
		messages: input.messages,
		...(system ? { system } : {}),
		...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
		...(input.signal ? { signal: input.signal } : {})
	};
}

function bind(provider: ChatProvider, input: GenerateInput): ChatProvider {
	return typeof provider.forContext === 'function' ? provider.forContext(input.ctx) : provider;
}

export function generateWithProvider(
	provider: ChatProvider,
	options: ProviderGenerateOptions = {}
): (input: GenerateInput) => Promise<GenerateResult> {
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

export function generateWithProviderStream(
	provider: ChatProvider,
	options: ProviderGenerateOptions = {}
): (input: GenerateInput) => AsyncIterable<ProviderStreamEvent> {
	return async function* (input) {
		const request = await buildRequest(options, input);
		yield* streamOf(bind(provider, input), request);
	};
}
