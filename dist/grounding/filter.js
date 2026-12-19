import { stripUnknownCitations } from './citation-scan.js';
import { resolveGroundingOptions } from './options.js';
import { LEAK_TEXTS } from './rules.js';
import { selectWith } from './select.js';
import { codePointLength, takeCodePoints } from './util.js';
const TAG = /(?:<|&lt;)\/?(?:documents?|question)(?:\s[^<>]{0,400})?\/?(?:>|&gt;)/giu;
function escapeRegExp(text) {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
const LEAKS = LEAK_TEXTS.map((text) => new RegExp(`(?:\\d{1,2}\\. )?${escapeRegExp(text)}`, 'g'));
function removeAll(text, pattern) {
    let count = 0;
    const next = text.replace(pattern, () => {
        count += 1;
        return '';
    });
    return { text: next, count };
}
const MAX_PASSES = 8;
function cleanPass(text, count, blocked, tally) {
    let current = text;
    for (let pass = 0; pass <= MAX_PASSES; pass += 1) {
        const before = current;
        for (const leak of LEAKS) {
            const step = removeAll(current, leak);
            current = step.text;
            tally.leakedLines += step.count;
        }
        const tags = removeAll(current, TAG);
        current = tags.text;
        tally.delimiterTags += tags.count;
        for (const pattern of blocked) {
            const step = removeAll(current, pattern);
            current = step.text;
            tally.blockedMatches += step.count;
        }
        const citations = stripUnknownCitations(current, count);
        current = citations.text;
        tally.unknownCitations += citations.removed;
        if (current === before)
            return current;
    }
    return undefined;
}
function settled(value) {
    if (value === undefined)
        throw new Error('the reply did not settle');
    return value;
}
function emit(o, event) {
    if (!o.onEvent)
        return;
    try {
        const pending = o.onEvent(event);
        if (pending && typeof pending.then === 'function')
            pending.then(undefined, () => undefined);
    }
    catch {
        return;
    }
}
export function createGroundedOutputFilter(options = {}) {
    const o = resolveGroundingOptions(options);
    return ({ text, documents, partial }) => {
        const tally = {
            leakedLines: 0,
            delimiterTags: 0,
            unknownCitations: 0,
            blockedMatches: 0
        };
        try {
            if (typeof text !== 'string')
                throw new TypeError('text must be a string');
            const count = selectWith(documents, o).length;
            let result = settled(cleanPass(text, count, o.blocked, tally));
            let truncated = false;
            if (codePointLength(result) > o.maxAnswerChars) {
                truncated = true;
                result = settled(cleanPass(takeCodePoints(result, o.maxAnswerChars).trimEnd(), count, o.blocked, tally));
            }
            const changed = truncated ||
                tally.leakedLines + tally.delimiterTags + tally.unknownCitations + tally.blockedMatches > 0;
            if (changed && partial !== true)
                emit(o, { kind: 'filtered', ...tally, truncated });
            return result;
        }
        catch {
            if (partial !== true)
                emit(o, { kind: 'error', ...tally, truncated: false });
            return '';
        }
    };
}
