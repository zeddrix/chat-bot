import type {
	BaselineComparison,
	BaselineOptions,
	CaseRegression,
	EvalCase,
	EvalHit,
	EvalSearch,
	MetricRegression,
	RetrievalAggregate,
	RetrievalBaseline,
	RetrievalBaselineCase,
	RetrievalCaseResult,
	RetrievalEvalOptions,
	RetrievalEvalReport,
	RetrievalThresholds,
	ThresholdCheck,
	ThresholdFailure
} from './types.js';
import { assertEvalCases, isRecord } from './util.js';

const THRESHOLD_KEYS = ['hitAt', 'mrr', 'noAnswerRate', 'maxErrors'];

export const DEFAULT_RETRIEVAL_KS: ReadonlyArray<number> = [1, 3, 5];

function isPositiveInteger(value: unknown): value is number {
	return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function resolveKs(ks: unknown): number[] {
	if (ks === undefined) return [...DEFAULT_RETRIEVAL_KS];
	if (!Array.isArray(ks) || ks.length === 0 || !ks.every(isPositiveInteger)) {
		throw new TypeError('ks must be a non-empty array of positive integers');
	}
	return [...new Set(ks as number[])].sort((a, b) => a - b);
}

function toSearch(retriever: unknown): EvalSearch {
	if (typeof retriever === 'function') return retriever as EvalSearch;
	if (isRecord(retriever) && typeof retriever.retrieve === 'function') {
		const retrieve = retriever.retrieve as (
			query: string,
			options: { limit: number }
		) => Promise<ReadonlyArray<EvalHit>>;
		return (query, options) => retrieve.call(retriever, query, options);
	}
	throw new TypeError('retriever must be a retriever or a search function');
}

function sourcesOf(hits: unknown, limit: number, minScore: number | undefined): string[] {
	if (!Array.isArray(hits)) throw new TypeError('the retriever did not return an array');
	const sources: string[] = [];
	for (const hit of (hits as unknown[]).slice(0, limit)) {
		if (!isRecord(hit) || typeof hit.id !== 'string') {
			throw new TypeError('the retriever returned a malformed hit');
		}
		if (minScore !== undefined && typeof hit.score === 'number' && hit.score < minScore) continue;
		const source = typeof hit.documentId === 'string' ? hit.documentId : hit.id;
		if (!sources.includes(source)) sources.push(source);
	}
	return sources;
}

function hitMap(ks: ReadonlyArray<number>, rank: number | null): Record<number, boolean> {
	const hitAt: Record<number, boolean> = {};
	for (const k of ks) hitAt[k] = rank !== null && rank <= k;
	return hitAt;
}

async function scoreCase(
	search: EvalSearch,
	entry: EvalCase,
	ks: ReadonlyArray<number>,
	limit: number,
	minScore: number | undefined
): Promise<RetrievalCaseResult> {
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
	} catch (error) {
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

function aggregate(results: ReadonlyArray<RetrievalCaseResult>, ks: ReadonlyArray<number>) {
	const positives = results.filter((result) => !result.negative);
	const negatives = results.filter((result) => result.negative);
	const hitAt: Record<number, number | null> = {};
	for (const k of ks) {
		hitAt[k] =
			positives.length === 0
				? null
				: positives.filter((result) => result.hitAt[k] === true).length / positives.length;
	}
	const summary: RetrievalAggregate = {
		cases: results.length,
		positives: positives.length,
		negatives: negatives.length,
		errors: results.filter((result) => result.error !== undefined).length,
		hitAt,
		mrr:
			positives.length === 0
				? null
				: positives.reduce((sum, result) => sum + result.reciprocalRank, 0) / positives.length,
		noAnswerRate:
			negatives.length === 0
				? null
				: negatives.filter((result) => result.noAnswer).length / negatives.length
	};
	return summary;
}

export async function runRetrievalEval(
	options: RetrievalEvalOptions
): Promise<RetrievalEvalReport> {
	if (!isRecord(options)) throw new TypeError('runRetrievalEval needs options');
	const search = toSearch(options.retriever);
	const cases = assertEvalCases(options.cases);
	const ks = resolveKs(options.ks);
	const limit = options.limit === undefined ? ks[ks.length - 1]! : options.limit;
	if (!isPositiveInteger(limit)) throw new TypeError('limit must be a positive integer');
	const { minScore } = options;
	if (minScore !== undefined && (typeof minScore !== 'number' || !Number.isFinite(minScore))) {
		throw new TypeError('minScore must be a finite number');
	}
	const results: RetrievalCaseResult[] = [];
	for (const entry of cases) results.push(await scoreCase(search, entry, ks, limit, minScore));
	const byCategory: Record<string, RetrievalAggregate> = {};
	for (const category of new Set(results.flatMap((r) => (r.category ? [r.category] : [])))) {
		byCategory[category] = aggregate(
			results.filter((result) => result.category === category),
			ks
		);
	}
	return { ks, limit, cases: results, aggregate: aggregate(results, ks), byCategory };
}

function checkRate(value: unknown, name: string): number {
	if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
		throw new TypeError(`${name} must be a number from 0 to 1`);
	}
	return value;
}

function below(
	failures: ThresholdFailure[],
	metric: string,
	actual: number | null,
	required: number
): void {
	if (actual === null) {
		failures.push({ metric, actual, required, reason: `${metric} has no cases to measure` });
	} else if (actual < required) {
		failures.push({
			metric,
			actual,
			required,
			reason: `${metric} ${actual.toFixed(3)} is below ${required.toFixed(3)}`
		});
	}
}

export function checkRetrievalThresholds(
	aggregateResult: RetrievalAggregate,
	thresholds: RetrievalThresholds
): ThresholdCheck {
	if (!isRecord(aggregateResult))
		throw new TypeError('checkRetrievalThresholds needs an aggregate');
	if (!isRecord(thresholds)) throw new TypeError('thresholds must be an object');
	const unknown = Object.keys(thresholds).find((key) => !THRESHOLD_KEYS.includes(key));
	if (unknown !== undefined) throw new TypeError(`unknown threshold ${unknown}`);
	const failures: ThresholdFailure[] = [];
	if (thresholds.hitAt !== undefined) {
		if (!isRecord(thresholds.hitAt)) throw new TypeError('hitAt thresholds must be an object');
		const ordered = Object.entries(thresholds.hitAt)
			.map(([k, value]) => {
				if (!isPositiveInteger(Number(k)))
					throw new TypeError('hitAt keys must be positive integers');
				return [Number(k), checkRate(value, `hitAt ${k}`)] as const;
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
		below(
			failures,
			'noAnswerRate',
			aggregateResult.noAnswerRate,
			checkRate(thresholds.noAnswerRate, 'noAnswerRate')
		);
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

function checkBaseline(value: unknown): RetrievalBaseline {
	if (
		!isRecord(value) ||
		!Array.isArray(value.cases) ||
		!isRecord(value.aggregate) ||
		!isRecord(value.aggregate.hitAt) ||
		!(value.cases as unknown[]).every(
			(entry) =>
				isRecord(entry) &&
				typeof entry.id === 'string' &&
				typeof entry.negative === 'boolean' &&
				typeof entry.noAnswer === 'boolean' &&
				(entry.rank === null || isPositiveInteger(entry.rank))
		)
	) {
		throw new TypeError('baseline must hold cases and an aggregate');
	}
	return value as unknown as RetrievalBaseline;
}

function regressionOf(
	was: RetrievalBaselineCase,
	now: RetrievalBaselineCase
): CaseRegression | undefined {
	const detail = { id: was.id, baselineRank: was.rank, currentRank: now.rank };
	if (was.negative !== now.negative) return { ...detail, reason: 'case_changed' };
	if (was.negative) {
		return was.noAnswer && !now.noAnswer ? { ...detail, reason: 'answered_negative' } : undefined;
	}
	if (was.rank === null) return undefined;
	if (now.rank === null) return { ...detail, reason: 'lost' };
	return now.rank > was.rank ? { ...detail, reason: 'rank_dropped' } : undefined;
}

function improved(was: RetrievalBaselineCase, now: RetrievalBaselineCase): boolean {
	if (was.negative !== now.negative) return false;
	if (was.negative) return !was.noAnswer && now.noAnswer;
	if (now.rank === null) return false;
	return was.rank === null || now.rank < was.rank;
}

export function compareToBaseline(
	current: RetrievalEvalReport,
	baseline: RetrievalBaseline,
	options: BaselineOptions = {}
): BaselineComparison {
	const before = checkBaseline(baseline);
	const now = checkBaseline(current);
	const tolerance = options.tolerance ?? 0;
	if (typeof tolerance !== 'number' || !Number.isFinite(tolerance) || tolerance < 0) {
		throw new TypeError('tolerance must be a non-negative number');
	}
	const currentById = new Map(now.cases.map((entry) => [entry.id, entry]));
	const baselineIds = new Set(before.cases.map((entry) => entry.id));
	const regressedCases: CaseRegression[] = [];
	const improvedCases: string[] = [];
	const missingCases: string[] = [];
	for (const was of before.cases) {
		const is = currentById.get(was.id);
		if (!is) {
			missingCases.push(was.id);
			continue;
		}
		const regression = regressionOf(was, is);
		if (regression) regressedCases.push(regression);
		else if (improved(was, is)) improvedCases.push(was.id);
	}
	const addedCases = now.cases.filter((entry) => !baselineIds.has(entry.id)).map((e) => e.id);
	const metricRegressions: MetricRegression[] = [];
	const compare = (
		metric: string,
		was: number | null | undefined,
		is: number | null | undefined
	) => {
		if (typeof was !== 'number') return;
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
		passed:
			regressedCases.length === 0 && missingCases.length === 0 && metricRegressions.length === 0,
		regressedCases,
		improvedCases,
		missingCases,
		addedCases,
		metricRegressions
	};
}
