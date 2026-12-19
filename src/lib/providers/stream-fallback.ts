import type { ChatProvider, ProviderRequest, ProviderStreamEvent } from './types.js';

export async function* streamViaGenerate(
	provider: ChatProvider,
	request: ProviderRequest
): AsyncGenerator<ProviderStreamEvent, void, undefined> {
	const result = await provider.generate(request);
	if (result.text !== '') yield { type: 'delta', text: result.text };
	if (result.toolCalls && result.toolCalls.length > 0) {
		yield { type: 'tool_calls', calls: result.toolCalls };
	}
	if (result.inputTokens !== undefined || result.outputTokens !== undefined) {
		yield {
			type: 'usage',
			...(result.inputTokens !== undefined ? { inputTokens: result.inputTokens } : {}),
			...(result.outputTokens !== undefined ? { outputTokens: result.outputTokens } : {})
		};
	}
	yield {
		type: 'done',
		provider: result.provider,
		model: result.model,
		...(result.keyIndex !== undefined ? { keyIndex: result.keyIndex } : {})
	};
}

export function streamOf(
	provider: ChatProvider,
	request: ProviderRequest
): AsyncIterable<ProviderStreamEvent> {
	return typeof provider.stream === 'function'
		? provider.stream(request)
		: streamViaGenerate(provider, request);
}
