import type { GenerateInput } from '../core/types.js';
import { generateWithProviderStream } from '../providers/generate.js';
import type { ChatProvider, ProviderStreamEvent } from '../providers/types.js';
import { resolveGroundingOptions } from './options.js';
import { renderUserContent, selectWith } from './select.js';
import { buildSystem } from './system.js';
import type { GroundingOptions } from './types.js';
import { isRecord } from './util.js';

export type GroundedProviderSource = ChatProvider | ((input: GenerateInput) => ChatProvider);

function isProvider(value: unknown): value is ChatProvider {
	return isRecord(value) && typeof value.generate === 'function';
}

export function createGroundedGenerateStream(
	provider: GroundedProviderSource,
	options: GroundingOptions = {}
): (input: GenerateInput) => AsyncIterable<ProviderStreamEvent> {
	if (typeof provider !== 'function' && !isProvider(provider)) {
		throw new TypeError(
			'createGroundedGenerateStream needs a provider with a generate function or a function that returns one'
		);
	}
	const resolved = resolveGroundingOptions(options);
	const system = buildSystem(resolved);
	return (input) => {
		const bound = typeof provider === 'function' ? provider(input) : provider;
		if (!isProvider(bound)) {
			throw new TypeError('the provider function must return a provider with a generate function');
		}
		const userContent = renderUserContent(selectWith(input.documents, resolved), input.userMessage);
		return generateWithProviderStream(bound, {
			system,
			...(resolved.maxTokens !== undefined ? { maxTokens: resolved.maxTokens } : {})
		})({
			...input,
			messages: [...input.history, { role: 'user', content: userContent }]
		});
	};
}
