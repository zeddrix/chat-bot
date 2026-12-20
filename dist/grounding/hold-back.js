import { createGroundedOutputFilter } from './filter.js';
import { neutralLeakTexts, neutralToolLeakTexts, TOOL_MODE_LEAK_TEXTS } from './leaks.js';
import { resolveGroundingOptions } from './options.js';
import { LEAK_TEXTS } from './rules.js';
import { selectWith } from './select.js';
import { codePointLength } from './util.js';
const TAG_WINDOW = 4096;
const CITATION_WINDOW = 256;
const REGEX_HOLD_BACK = 512;
const MAX_ROUNDS = 16;
const LEAK_WINDOW = Math.max(...LEAK_TEXTS.map((text) => text.length)) + 8;
const TOOL_LEAK_WINDOW = Math.max(...TOOL_MODE_LEAK_TEXTS.map((text) => text.length)) + 8;
const TAG_NAMES = ['documents', 'document', 'question'];
const TOOL_TAG_NAMES = [...TAG_NAMES, 'tool_result'];
const NUMBER_PREFIX = /^\d{1,2}(?:\.(?: )?)?$/;
const NUMBER_LEAD = /^\d{1,2}\. /;
const CITATION_TAIL = /(?:\[[\d, \t]{0,40}\]?)+$/u;
const CITATION_RUN_END = /(?:\[[\d, \t]{0,40}\])+$/u;
function plausibleTagHead(head, names) {
    const lowered = (head.startsWith('/') ? head.slice(1) : head).toLowerCase();
    if (lowered === '')
        return true;
    for (const name of names) {
        if (name.startsWith(lowered))
            return true;
        if (lowered.startsWith(name) && /^[\s/&]/u.test(lowered.slice(name.length)))
            return true;
        if (lowered === name)
            return true;
    }
    return false;
}
function unsettledTagStart(text, names) {
    const length = text.length;
    const from = Math.max(0, length - TAG_WINDOW);
    const openers = Array.from(text.slice(from).matchAll(/<|&lt;/giu));
    for (const [index, opener] of openers.entries()) {
        const start = from + opener.index;
        const next = openers[index + 1];
        const head = text.slice(start + opener[0].length, next ? from + next.index : length);
        if (plausibleTagHead(head, names))
            return start;
    }
    const partial = /&(?:l|lt)?$/iu.exec(text);
    return partial ? partial.index : length;
}
function isLeakPrefix(suffix, leaks) {
    if (NUMBER_PREFIX.test(suffix))
        return true;
    const lead = NUMBER_LEAD.exec(suffix);
    const rest = lead ? suffix.slice(lead[0].length) : suffix;
    if (rest === '')
        return false;
    return leaks.some((leak) => leak.startsWith(rest));
}
function leakStart(text, leaks, leakWindow) {
    const length = text.length;
    for (let start = Math.max(0, length - leakWindow); start < length; start += 1) {
        if (isLeakPrefix(text.slice(start), leaks))
            return start;
    }
    return length;
}
function citationStart(text) {
    const offset = Math.max(0, text.length - CITATION_WINDOW);
    const found = CITATION_TAIL.exec(text.slice(offset));
    return found ? offset + found.index : text.length;
}
function whitespaceStart(text) {
    let start = text.length;
    while (start > 0 && /\s/u.test(text.charAt(start - 1)))
        start -= 1;
    return start;
}
function lastPoints(text, count) {
    let start = text.length;
    let taken = 0;
    while (start > 0 && taken < count) {
        const low = text.charCodeAt(start - 1);
        const high = start > 1 ? text.charCodeAt(start - 2) : 0;
        start -= low >= 0xdc00 && low <= 0xdfff && high >= 0xd800 && high <= 0xdbff ? 2 : 1;
        taken += 1;
    }
    return start;
}
function extendBack(text, from) {
    let start = from;
    for (let round = 0; round < 4; round += 1) {
        while (start > 0 && (text.charAt(start - 1) === ' ' || text.charAt(start - 1) === '\t')) {
            start -= 1;
        }
        const offset = Math.max(0, start - CITATION_WINDOW);
        const found = CITATION_RUN_END.exec(text.slice(offset, start));
        if (!found)
            break;
        start = offset + found.index;
    }
    return start;
}
export function createGroundedStreamHoldBack(options = {}) {
    const o = resolveGroundingOptions(options);
    const tools = o.toolResultsAreSources;
    const names = tools ? TOOL_TAG_NAMES : TAG_NAMES;
    const rawLeaks = tools ? TOOL_MODE_LEAK_TEXTS : LEAK_TEXTS;
    const leakWindow = tools ? TOOL_LEAK_WINDOW : LEAK_WINDOW;
    const neutralTexts = tools ? neutralToolLeakTexts : neutralLeakTexts;
    const filter = createGroundedOutputFilter(options);
    const seen = { last: undefined };
    const lastEvent = () => seen.last;
    const counting = createGroundedOutputFilter({
        ...options,
        onEvent: (event) => {
            seen.last = event;
        }
    });
    const patterns = options.blockedPatterns ?? [];
    let blocked = 0;
    for (const pattern of patterns) {
        blocked = Math.max(blocked, typeof pattern === 'string' ? codePointLength(pattern) - 1 : REGEX_HOLD_BACK);
    }
    function tailStart(head) {
        const start = Math.min(whitespaceStart(head), citationStart(head), blocked > 0 ? lastPoints(head, blocked) : head.length);
        return start < head.length ? extendBack(head, start) : start;
    }
    function settledEnd(text) {
        let end = text.length;
        for (let round = 0; round < MAX_ROUNDS; round += 1) {
            const head = text.slice(0, end);
            const start = Math.min(whitespaceStart(head), citationStart(head));
            if (start >= head.length)
                return end;
            end = extendBack(head, start);
        }
        return 0;
    }
    function unsafeStart(base, leaks) {
        let end = base.length;
        for (let round = 0; round < MAX_ROUNDS; round += 1) {
            const head = base.slice(0, end);
            const tail = settledEnd(head.slice(0, tailStart(head)));
            const kept = head.slice(0, tail);
            const next = Math.min(leakStart(kept, leaks, leakWindow), unsettledTagStart(kept, names));
            if (next >= tail)
                return tail;
            end = next;
        }
        return 0;
    }
    return ({ text, raw, documents, ctx }) => {
        if (typeof text !== 'string')
            return 0;
        try {
            const source = typeof raw === 'string' ? raw : text;
            const count = selectWith(documents, o).length;
            seen.last = undefined;
            counting({ text: source, documents, ctx });
            const tally = lastEvent();
            if (tally && tally.leakedLines + tally.delimiterTags + tally.blockedMatches > 0) {
                return codePointLength(text);
            }
            const leakRaw = leakStart(source, rawLeaks, leakWindow);
            const rawStart = Math.min(leakRaw, unsettledTagStart(source.slice(0, leakRaw), names));
            let base = text;
            if (rawStart < source.length) {
                const safe = filter({ text: source.slice(0, rawStart), documents, ctx, partial: true });
                if (typeof safe !== 'string' || !text.startsWith(safe))
                    return codePointLength(text);
                base = safe;
            }
            const kept = base.slice(0, unsafeStart(base, [...rawLeaks, ...neutralTexts(count)]));
            return codePointLength(text) - codePointLength(kept);
        }
        catch {
            return codePointLength(text);
        }
    };
}
