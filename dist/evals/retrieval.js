import { assertEvalCases, isRecord } from './util.js';
const THRESHOLD_KEYS = ['hitAt', 'mrr', 'noAnswerRate', 'maxErrors'];
export const DEFAULT_RETRIEVAL_KS = [1, 3, 5];
function isPositiveInteger(value) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}
function resolveKs(ks) {
    if (ks === undefined)
        return [...DEFAULT_RETRIEVAL_KS];
    if (!Array.isArray(ks) || ks.length === 0 || !ks.every(isPositiveInteger)) {
        throw new TypeError('ks must be a non-empty array of positive integers');
    }
    return [...new Set(ks)].sort((a, b) => a - b);
}
function toSearch(retriever) {
    if (typeof retriever === 'function')
        return retriever;
    if (isRecord(retriever) && typeof retriever.retrieve === 'function') {
        const retrieve = retriever.retrieve;
        return (query, options) => retrieve.call(retriever, query, options);
    }
    throw new TypeError('retriever must be a retriever or a search function');
}
function sourcesOf(hits, limit, minScore) {
    if (!Array.isArray(hits))
        throw new TypeError('the retriever did not return an array');
    const sources = [];
    for (const hit of hits.slice(0, limit)) {
        if (!isRecord(hit) || typeof hit.id !== 'string') {
            throw new TypeError('the retriever returned a malformed hit');
        }
        if (minScore !== undefined && typeof hit.score === 'number' && hit.score < minScore)
            continue;
        const source = typeof hit.documentId === 'string' ? hit.documentId : hit.id;
        if (!sources.includes(source))
            sources.push(source);
    }
    return sources;
}
function hitMap(ks, rank) {
    const hitAt = {};
    for (const k of ks)
        hitAt[k] = rank !== null && rank <= k;
    return hitAt;
}
async function scoreCase(search, entry, ks, limit, minScore) {
    const negative = entry.expected.length === 0;
    const base = {
        id: entry.id,
        query: entry.query,
        ...(entry.category !== undefined ? { category: entry.category } : {}),
        expected: [...entry.expected],
        negative
    };
    try {
        const retrieved = sourcesOf(await search(entry.query, { limit }), limit, minScore);
        const index = retrieved.findIndex((source) => entry.expected.includes(source));
        const rank = index === -1 ? null : index + 1;
        return {
            ...base,
            retrieved,
            rank,
            hitAt: hitMap(ks, rank),
            reciprocalRank: rank === null ? 0 : 1 / rank,
            noAnswer: retrieved.length === 0
        };
    }
    catch (error) {
        return {
            ...base,
            retrieved: [],
            rank: null,
            hitAt: hitMap(ks, null),
            reciprocalRank: 0,
            noAnswer: false,
            error: error instanceof Error ? error.message : 'retrieval failed'
        };
    }
}
function aggregate(results, ks) {
    const positives = results.filter((result) => !result.negative);
    const negatives = results.filter((result) => result.negative);
    const hitAt = {};
    for (const k of ks) {
        hitAt[k] =
            positives.length === 0
                ? null
                : positives.filter((result) => result.hitAt[k] === true).length / positives.length;
    }
    const summary = {
        cases: results.length,
        positives: positives.length,
        negatives: negatives.length,
        errors: results.filter((result) => result.error !== undefined).length,
        hitAt,
        mrr: positives.length === 0
            ? null
            : positives.reduce((sum, result) => sum + result.reciprocalRank, 0) / positives.length,
        noAnswerRate: negatives.length === 0
            ? null
            : negatives.filter((result) => result.noAnswer).length / negatives.length
    };
    return summary;
}
export async function runRetrievalEval(options) {
    if (!isRecord(options))
        throw new TypeError('runRetrievalEval needs options');
    const search = toSearch(options.retriever);
    const cases = assertEvalCases(options.cases);
    const ks = resolveKs(options.ks);
    const limit = options.limit === undefined ? ks[ks.length - 1] : options.limit;
    if (!isPositiveInteger(limit))
        throw new TypeError('limit must be a positive integer');
    const { minScore } = options;
    if (minScore !== undefined && (typeof minScore !== 'number' || !Number.isFinite(minScore))) {
        throw new TypeError('minScore must be a finite number');
    }
    const results = [];
    for (const entry of cases)
        results.push(await scoreCase(search, entry, ks, limit, minScore));
    const byCategory = {};
    for (const category of new Set(results.flatMap((r) => (r.category ? [r.category] : [])))) {
        byCategory[category] = aggregate(results.filter((result) => result.category === category), ks);
    }
    return { ks, limit, cases: results, aggregate: aggregate(results, ks), byCategory };
}
function checkRate(value, name) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
        throw new TypeError(`${name} must be a number from 0 to 1`);
    }
    return value;
}
function below(failures, metric, actual, required) {
    if (actual === null) {
        failures.push({ metric, actual, required, reason: `${metric} has no cases to measure` });
    }
    else if (actual < required) {
        failures.push({
            metric,
            actual,
            required,
            reason: `${metric} ${actual.toFixed(3)} is below ${required.toFixed(3)}`
        });
    }
}
export function checkRetrievalThresholds(aggregateResult, thresholds) {
    if (!isRecord(aggregateResult))
        throw new TypeError('checkRetrievalThresholds needs an aggregate');
    if (!isRecord(thresholds))
        throw new TypeError('thresholds must be an object');
    const unknown = Object.keys(thresholds).find((key) => !THRESHOLD_KEYS.includes(key));
    if (unknown !== undefined)
        throw new TypeError(`unknown threshold ${unknown}`);
    const failures = [];
    if (thresholds.hitAt !== undefined) {
        if (!isRecord(thresholds.hitAt))
            throw new TypeError('hitAt thresholds must be an object');
        const ordered = Object.entries(thresholds.hitAt)
            .map(([k, value]) => {
            if (!isPositiveInteger(Number(k)))
                throw new TypeError('hitAt keys must be positive integers');
            return [Number(k), checkRate(value, `hitAt ${k}`)];
        })
            .sort((a, b) => a[0] - b[0]);
        for (const [k, required] of ordered) {
            below(failures, `hit@${k}`, aggregateResult.hitAt[k] ?? null, required);
        }
    }
    if (thresholds.mrr !== undefined) {
        below(failures, 'mrr', aggregateResult.mrr, checkRate(thresholds.mrr, 'mrr'));
    }
    if (thresholds.noAnswerRate !== undefined) {
        below(failures, 'noAnswerRate', aggregateResult.noAnswerRate, checkRate(thresholds.noAnswerRate, 'noAnswerRate'));
    }
    const maxErrors = thresholds.maxErrors ?? 0;
    if (typeof maxErrors !== 'number' || !Number.isSafeInteger(maxErrors) || maxErrors < 0) {
        throw new TypeError('maxErrors must be a non-negative integer');
    }
    if (aggregateResult.errors > maxErrors) {
        failures.push({
            metric: 'errors',
            actual: aggregateResult.errors,
            required: maxErrors,
            reason: `${aggregateResult.errors} cases failed to run, at most ${maxErrors} allowed`
        });
    }
    return { passed: failures.length === 0, failures };
}
function checkBaseline(value) {
    if (!isRecord(value) ||
        !Array.isArray(value.cases) ||
        !isRecord(value.aggregate) ||
        !isRecord(value.aggregate.hitAt) ||
        !value.cases.every((entry) => isRecord(entry) &&
            typeof entry.id === 'string' &&
            typeof entry.negative === 'boolean' &&
            typeof entry.noAnswer === 'boolean' &&
            (entry.rank === null || isPositiveInteger(entry.rank)))) {
        throw new TypeError('baseline must hold cases and an aggregate');
    }
    return value;
}
function regressionOf(was, now) {
    const detail = { id: was.id, baselineRank: was.rank, currentRank: now.rank };
    if (was.negative !== now.negative)
        return { ...detail, reason: 'case_changed' };
    if (was.negative) {
        return was.noAnswer && !now.noAnswer ? { ...detail, reason: 'answered_negative' } : undefined;
    }
    if (was.rank === null)
        return undefined;
    if (now.rank === null)
        return { ...detail, reason: 'lost' };
    return now.rank > was.rank ? { ...detail, reason: 'rank_dropped' } : undefined;
}
function improved(was, now) {
    if (was.negative !== now.negative)
        return false;
    if (was.negative)
        return !was.noAnswer && now.noAnswer;
    if (now.rank === null)
        return false;
    return was.rank === null || now.rank < was.rank;
}
export function compareToBaseline(current, baseline, options = {}) {
    const before = checkBaseline(baseline);
    const now = checkBaseline(current);
    const tolerance = options.tolerance ?? 0;
    if (typeof tolerance !== 'number' || !Number.isFinite(tolerance) || tolerance < 0) {
        throw new TypeError('tolerance must be a non-negative number');
    }
    const currentById = new Map(now.cases.map((entry) => [entry.id, entry]));
    const baselineIds = new Set(before.cases.map((entry) => entry.id));
    const regressedCases = [];
    const improvedCases = [];
    const missingCases = [];
    for (const was of before.cases) {
        const is = currentById.get(was.id);
        if (!is) {
            missingCases.push(was.id);
            continue;
        }
        const regression = regressionOf(was, is);
        if (regression)
            regressedCases.push(regression);
        else if (improved(was, is))
            improvedCases.push(was.id);
    }
    const addedCases = now.cases.filter((entry) => !baselineIds.has(entry.id)).map((e) => e.id);
    const metricRegressions = [];
    const compare = (metric, was, is) => {
        if (typeof was !== 'number')
            return;
        const value = typeof is === 'number' ? is : null;
        if (value === null || value < was - tolerance) {
            metricRegressions.push({ metric, baseline: was, current: value });
        }
    };
    for (const k of Object.keys(before.aggregate.hitAt)
        .map(Number)
        .sort((a, b) => a - b)) {
        compare(`hit@${k}`, before.aggregate.hitAt[k], now.aggregate.hitAt[k]);
    }
    compare('mrr', before.aggregate.mrr, now.aggregate.mrr);
    compare('noAnswerRate', before.aggregate.noAnswerRate, now.aggregate.noAnswerRate);
    return {
        passed: regressedCases.length === 0 && missingCases.length === 0 && metricRegressions.length === 0,
        regressedCases,
        improvedCases,
        missingCases,
        addedCases,
        metricRegressions
    };
}
