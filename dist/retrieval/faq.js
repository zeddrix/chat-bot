import { normalizeQuestion } from './answer-cache.js';
import { isRecord } from './util.js';
const DEFAULT_THRESHOLD = 0.8;
function jaccard(left, right) {
    if (left.size === 0 || right.size === 0)
        return 0;
    let shared = 0;
    for (const token of left) {
        if (right.has(token))
            shared += 1;
    }
    return shared / (left.size + right.size - shared);
}
function nonEmptyString(value) {
    return typeof value === 'string' && value.length > 0;
}
export function createFaqMatcher(entries, options = {}) {
    if (!Array.isArray(entries))
        throw new TypeError('FAQ entries must be an array');
    const threshold = options.threshold ?? DEFAULT_THRESHOLD;
    if (typeof threshold !== 'number' ||
        !Number.isFinite(threshold) ||
        threshold <= 0 ||
        threshold > 1) {
        throw new TypeError('threshold must be a number above 0 and at most 1');
    }
    const maxChars = options.maxQuestionChars;
    const ids = new Set();
    const prepared = entries.map((entry, index) => {
        if (!isRecord(entry) || !nonEmptyString(entry.question) || !nonEmptyString(entry.answer)) {
            throw new TypeError('each FAQ entry needs a question and an answer');
        }
        if (entry.id !== undefined && !nonEmptyString(entry.id)) {
            throw new TypeError('an FAQ entry id must be a non-empty string');
        }
        const aliases = entry.aliases ?? [];
        if (!Array.isArray(aliases) || !aliases.every((alias) => typeof alias === 'string')) {
            throw new TypeError('FAQ aliases must be an array of strings');
        }
        const id = entry.id ?? `faq-${index}`;
        if (ids.has(id))
            throw new TypeError('FAQ entry ids must be unique');
        ids.add(id);
        const phrases = [entry.question, ...aliases]
            .map((phrase) => normalizeQuestion(phrase, maxChars))
            .filter((text) => text.length > 0)
            .map((text) => ({ text, tokens: new Set(text.split(' ')) }));
        return { id, question: entry.question, answer: entry.answer, phrases };
    });
    return (question) => {
        const normalized = normalizeQuestion(String(question), maxChars);
        if (!normalized)
            return null;
        const tokens = new Set(normalized.split(' '));
        let best = null;
        for (const entry of prepared) {
            for (const phrase of entry.phrases) {
                const exact = phrase.text === normalized;
                const score = exact ? 1 : jaccard(tokens, phrase.tokens);
                if (score > (best?.score ?? 0)) {
                    best = {
                        id: entry.id,
                        question: entry.question,
                        answer: entry.answer,
                        score,
                        exact
                    };
                }
            }
        }
        return best && best.score >= threshold ? best : null;
    };
}
export function withFaqShortCircuit(generate, matcher, options = {}) {
    if (typeof generate !== 'function')
        throw new TypeError('withFaqShortCircuit needs a generate function');
    if (typeof matcher !== 'function')
        throw new TypeError('withFaqShortCircuit needs a matcher');
    const emit = (event) => {
        try {
            const pending = options.onEvent?.(event);
            if (pending && typeof pending.then === 'function')
                pending.then(undefined, () => undefined);
        }
        catch {
            return;
        }
    };
    return async (input) => {
        let match;
        try {
            match = matcher(input.userMessage);
        }
        catch {
            emit({ kind: 'error' });
            return generate(input);
        }
        if (match) {
            emit({ kind: 'faq', id: match.id, score: match.score });
            return { text: match.answer };
        }
        emit({ kind: 'miss' });
        return generate(input);
    };
}
