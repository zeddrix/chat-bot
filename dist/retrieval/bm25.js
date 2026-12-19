import { takeCodePoints, throwIfAborted } from './util.js';
import { computeCorpusVersion } from './version.js';
export const DEFAULT_BM25_K1 = 1.2;
export const DEFAULT_BM25_B = 0.75;
const DEFAULT_LIMIT = 5;
const DEFAULT_MAX_LIMIT = 20;
const DEFAULT_MAX_QUERY_CHARS = 500;
const DEFAULT_BOOSTS = { title: 2, headings: 2, body: 1 };
const SEPARATORS = /[^\p{L}\p{M}\p{N}]+/u;
const MARKS = /\p{M}/gu;
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function normalizeText(text, foldDiacritics) {
    const lowered = text.normalize('NFKC').toLowerCase();
    return foldDiacritics ? lowered.normalize('NFD').replace(MARKS, '').normalize('NFC') : lowered;
}
function splitTokens(text, foldDiacritics) {
    return normalizeText(text, foldDiacritics)
        .split(SEPARATORS)
        .filter((token) => token.length > 0);
}
function stopwordSet(stopwords, foldDiacritics) {
    if (stopwords === undefined)
        return new Set();
    if (typeof stopwords === 'string' || stopwords === null || typeof stopwords !== 'object') {
        throw new TypeError('stopwords must be an iterable of strings');
    }
    const iterable = stopwords;
    if (typeof iterable[Symbol.iterator] !== 'function') {
        throw new TypeError('stopwords must be an iterable of strings');
    }
    const set = new Set();
    for (const word of stopwords) {
        if (typeof word !== 'string')
            throw new TypeError('stopwords must be strings');
        for (const token of splitTokens(word, foldDiacritics))
            set.add(token);
    }
    return set;
}
export function tokenize(text, options = {}) {
    const fold = options.foldDiacritics === true;
    const stop = stopwordSet(options.stopwords, fold);
    return splitTokens(text, fold).filter((token) => !stop.has(token));
}
function checkNumber(value, name, min, max) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
        throw new TypeError(`${name} must be a number from ${min} to ${max}`);
    }
    return value;
}
function checkPositiveInteger(value, name) {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
        throw new TypeError(`${name} must be a positive integer`);
    }
    return value;
}
function buildSynonyms(synonyms, fold) {
    const map = new Map();
    if (synonyms === undefined)
        return map;
    if (!isRecord(synonyms))
        throw new TypeError('synonyms must be an object');
    for (const [key, values] of Object.entries(synonyms)) {
        const keyTokens = splitTokens(key, fold);
        const only = keyTokens[0];
        if (keyTokens.length !== 1 || only === undefined) {
            throw new TypeError('each synonym key must be a single word');
        }
        if (!Array.isArray(values) || !values.every((value) => typeof value === 'string')) {
            throw new TypeError('each synonym entry must be an array of strings');
        }
        const expansion = values.flatMap((value) => splitTokens(value, fold));
        map.set(only, [...(map.get(only) ?? []), ...expansion]);
    }
    return map;
}
function resolveConfig(options) {
    if (options !== undefined && !isRecord(options)) {
        throw new TypeError('BM25 options must be an object');
    }
    const given = options ?? {};
    const fold = given.foldDiacritics === true;
    if (given.foldDiacritics !== undefined && typeof given.foldDiacritics !== 'boolean') {
        throw new TypeError('foldDiacritics must be a boolean');
    }
    const scope = given.synonymScope ?? 'both';
    if (scope !== 'both' && scope !== 'query') {
        throw new TypeError("synonymScope must be 'both' or 'query'");
    }
    const boostsGiven = given.fieldBoosts;
    if (boostsGiven !== undefined && !isRecord(boostsGiven)) {
        throw new TypeError('fieldBoosts must be an object');
    }
    const maxLimit = given.maxLimit === undefined
        ? DEFAULT_MAX_LIMIT
        : checkPositiveInteger(given.maxLimit, 'maxLimit');
    let defaultLimit = Math.min(DEFAULT_LIMIT, maxLimit);
    if (given.defaultLimit !== undefined) {
        defaultLimit = checkPositiveInteger(given.defaultLimit, 'defaultLimit');
        if (defaultLimit > maxLimit)
            throw new TypeError('defaultLimit cannot exceed maxLimit');
    }
    return {
        k1: given.k1 === undefined ? DEFAULT_BM25_K1 : checkNumber(given.k1, 'k1', 0, Infinity),
        b: given.b === undefined ? DEFAULT_BM25_B : checkNumber(given.b, 'b', 0, 1),
        scope,
        boosts: {
            title: checkNumber(boostsGiven?.title ?? DEFAULT_BOOSTS.title, 'fieldBoosts.title', 0, Infinity),
            headings: checkNumber(boostsGiven?.headings ?? DEFAULT_BOOSTS.headings, 'fieldBoosts.headings', 0, Infinity),
            body: checkNumber(boostsGiven?.body ?? DEFAULT_BOOSTS.body, 'fieldBoosts.body', 0, Infinity)
        },
        fold,
        defaultLimit,
        maxLimit,
        maxQueryChars: given.maxQueryChars === undefined
            ? DEFAULT_MAX_QUERY_CHARS
            : checkPositiveInteger(given.maxQueryChars, 'maxQueryChars'),
        stopwords: stopwordSet(given.stopwords, fold),
        synonyms: buildSynonyms(given.synonyms, fold)
    };
}
function copyChunks(chunks) {
    if (!Array.isArray(chunks))
        throw new TypeError('chunks must be an array');
    const seen = new Set();
    return chunks.map((entry) => {
        if (!isRecord(entry) ||
            typeof entry.id !== 'string' ||
            !entry.id ||
            typeof entry.documentId !== 'string' ||
            typeof entry.title !== 'string' ||
            typeof entry.text !== 'string' ||
            !Array.isArray(entry.headings) ||
            !entry.headings.every((heading) => typeof heading === 'string') ||
            (entry.url !== undefined && typeof entry.url !== 'string')) {
            throw new TypeError('a chunk needs id, documentId, title, headings and text');
        }
        if (seen.has(entry.id))
            throw new TypeError('chunk ids must be unique');
        seen.add(entry.id);
        return {
            id: entry.id,
            documentId: entry.documentId,
            title: entry.title,
            headings: [...entry.headings],
            text: entry.text,
            ...(entry.url !== undefined ? { url: entry.url } : {})
        };
    });
}
function compareText(a, b) {
    return a < b ? -1 : a > b ? 1 : 0;
}
function sortedList(values) {
    return [...values].sort(compareText);
}
export function createBm25Retriever(chunks, options = {}) {
    const config = resolveConfig(options);
    const copies = copyChunks(chunks);
    const { synonyms, stopwords, fold, scope, boosts } = config;
    const expand = (tokens) => {
        const out = [];
        for (const token of tokens) {
            out.push(token);
            const extra = synonyms.get(token);
            if (extra)
                out.push(...extra);
        }
        return out;
    };
    const tokensOf = (text) => splitTokens(text, fold).filter((token) => !stopwords.has(token));
    const frequencies = copies.map((chunk) => {
        const counts = new Map();
        const add = (tokens, weight) => {
            if (weight === 0)
                return;
            for (const token of scope === 'both' ? expand(tokens) : tokens) {
                counts.set(token, (counts.get(token) ?? 0) + weight);
            }
        };
        add(tokensOf(chunk.text), boosts.body);
        add(tokensOf(chunk.title), boosts.title);
        add(tokensOf(chunk.headings.join(' ')), boosts.headings);
        return counts;
    });
    const documentFrequency = new Map();
    for (const counts of frequencies) {
        for (const term of counts.keys()) {
            documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1);
        }
    }
    const lengths = frequencies.map((counts) => [...counts.values()].reduce((sum, count) => sum + count, 0));
    const averageLength = lengths.length === 0 ? 0 : lengths.reduce((sum, length) => sum + length, 0) / lengths.length;
    const versionConfig = {
        algorithm: 'bm25',
        k1: config.k1,
        b: config.b,
        stopwords: sortedList(stopwords),
        synonyms: Object.fromEntries(sortedList(synonyms.keys()).map((key) => [key, synonyms.get(key)])),
        synonymScope: scope,
        fieldBoosts: boosts,
        foldDiacritics: fold,
        defaultLimit: config.defaultLimit,
        maxLimit: config.maxLimit,
        maxQueryChars: config.maxQueryChars
    };
    let version;
    async function retrieve(query, retrieveOptions = {}) {
        if (typeof query !== 'string')
            throw new TypeError('query must be a string');
        let limit = config.defaultLimit;
        if (retrieveOptions.limit !== undefined) {
            limit = Math.min(checkPositiveInteger(retrieveOptions.limit, 'limit'), config.maxLimit);
        }
        const { signal } = retrieveOptions;
        throwIfAborted(signal);
        await Promise.resolve();
        throwIfAborted(signal);
        const queryTokens = expand(splitTokens(takeCodePoints(query, config.maxQueryChars), fold).filter((token) => !stopwords.has(token)));
        if (queryTokens.length === 0)
            return [];
        const total = copies.length;
        const idf = new Map();
        for (const term of new Set(queryTokens)) {
            const df = documentFrequency.get(term) ?? 0;
            idf.set(term, Math.log(1 + (total - df + 0.5) / (df + 0.5)));
        }
        const scored = [];
        frequencies.forEach((counts, position) => {
            const length = lengths[position] ?? 0;
            let score = 0;
            for (const term of queryTokens) {
                const tf = counts.get(term) ?? 0;
                if (tf === 0)
                    continue;
                const denominator = tf + config.k1 * (1 - config.b + config.b * (length / (averageLength || 1)));
                score += (idf.get(term) ?? 0) * ((tf * (config.k1 + 1)) / denominator);
            }
            if (score > 0)
                scored.push({ position, score });
        });
        scored.sort((a, b) => b.score - a.score ||
            compareText(copies[a.position]?.documentId ?? '', copies[b.position]?.documentId ?? '') ||
            a.position - b.position);
        return scored.slice(0, limit).map(({ position, score }) => {
            const chunk = copies[position];
            return {
                id: chunk.id,
                documentId: chunk.documentId,
                title: chunk.title,
                headings: [...chunk.headings],
                text: chunk.text,
                score,
                ...(chunk.url !== undefined ? { url: chunk.url } : {})
            };
        });
    }
    return {
        name: 'bm25',
        size: copies.length,
        retrieve,
        version: () => {
            if (version === undefined) {
                const attempt = computeCorpusVersion(copies, versionConfig);
                attempt.catch(() => {
                    version = undefined;
                });
                version = attempt;
            }
            return version;
        }
    };
}
