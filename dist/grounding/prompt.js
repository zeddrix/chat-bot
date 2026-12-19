import { resolveGroundingOptions } from './options.js';
import { renderUserContent, selectWith } from './select.js';
import { buildSystem } from './system.js';
import { isRecord } from './util.js';
export function buildGroundedSystemPrompt(options = {}) {
    return buildSystem(resolveGroundingOptions(options));
}
export function selectGroundedDocuments(documents, options = {}) {
    return selectWith(documents, resolveGroundingOptions(options));
}
export function buildGroundedPrompt(input, options = {}) {
    const o = resolveGroundingOptions(options);
    if (!isRecord(input) || typeof input.userMessage !== 'string') {
        throw new TypeError('buildGroundedPrompt needs documents and a userMessage string');
    }
    const selected = selectWith(input.documents, o);
    return {
        system: buildSystem(o),
        userContent: renderUserContent(selected, input.userMessage),
        sources: selected.map((doc) => doc.source)
    };
}
