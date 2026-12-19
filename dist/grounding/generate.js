import { generateWithProvider } from '../providers/generate.js';
import { resolveGroundingOptions } from './options.js';
import { renderUserContent, selectWith } from './select.js';
import { buildSystem } from './system.js';
import { isRecord } from './util.js';
export function createGroundedGenerate(provider, options = {}) {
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
