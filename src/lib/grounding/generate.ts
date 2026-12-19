import type { GenerateInput, GenerateResult } from '../core/types.js';
import { generateWithProvider } from '../providers/generate.js';
import type { ChatProvider } from '../providers/types.js';
import { resolveGroundingOptions } from './options.js';
import { renderUserContent, selectWith } from './select.js';
import { buildSystem } from './system.js';
import type { GroundingOptions } from './types.js';
import { isRecord } from './util.js';

export function createGroundedGenerate(
	provider: ChatProvider,
	options: GroundingOptions = {}
): (input: GenerateInput) => Promise<GenerateResult> {
	if (!isRecord(provider) || typeof provider.generate !== 'function') {
		throw new TypeError('createGroundedGenerate needs a provider with a generate function');
	}
	const resolved = resolveGroundingOptions(options);
	const system = buildSystem(resolved);
	return async (input) => {
		const userContent = renderUserContent(selectWith(input.documents, resolved), input.userMessage);
		return generateWithProvider(provider, {
			system,
			...(resolved.maxTokens !== undefined ? { maxTokens: resolved.maxTokens } : {})
		})({
			...input,
			messages: [...input.history, { role: 'user', content: userContent }]
		});
	};
}
