import { citedNumbers, stripUnknownCitations } from './citation-scan.js';
import { resolveGroundingOptions } from './options.js';
import { selectWith } from './select.js';
export function extractCitedSources(text, sources) {
    if (typeof text !== 'string' || !Array.isArray(sources))
        return [];
    return citedNumbers(text, sources.length).flatMap((marker) => {
        const source = sources[marker - 1];
        return source ? [{ ...source, marker }] : [];
    });
}
export function removeUnknownCitations(text, sourceCount) {
    if (typeof text !== 'string')
        return '';
    const count = Number.isSafeInteger(sourceCount) && sourceCount > 0 ? sourceCount : 0;
    return stripUnknownCitations(text, count).text;
}
export function createGroundedSourceResolver(options = {}) {
    const resolved = resolveGroundingOptions(options);
    return ({ reply, documents }) => {
        try {
            return extractCitedSources(reply, selectWith(documents, resolved).map((doc) => doc.source));
        }
        catch {
            return [];
        }
    };
}
