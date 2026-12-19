import { describe, expect, it } from 'vitest';
import {
	checkRetrievalThresholds,
	compareToBaseline,
	runRetrievalEval
} from '../../../lib/evals/retrieval.js';
import type {
	EvalCase,
	EvalSearch,
	RetrievalAggregate,
	RetrievalEvalReport,
	RetrievalThresholds
} from '../../../lib/evals/types.js';

function aggregate(extra: Partial<RetrievalAggregate> = {}): RetrievalAggregate {
	return {
		cases: 10,
		positives: 8,
		negatives: 2,
		errors: 0,
		hitAt: { 1: 0.5, 3: 0.75, 5: 0.875 },
		mrr: 0.625,
		noAnswerRate: 1,
		...extra
	};
}

function failureMetrics(thresholds: RetrievalThresholds, actual: RetrievalAggregate = aggregate()) {
	return checkRetrievalThresholds(actual, thresholds).failures.map((failure) => failure.metric);
}

describe('checkRetrievalThresholds', () => {
	it('given every metric exactly at its threshold, when it is checked, then it passes because only a value below the threshold fails', () => {
		const result = checkRetrievalThresholds(aggregate(), {
			hitAt: { 1: 0.5, 3: 0.75, 5: 0.875 },
			mrr: 0.625,
			noAnswerRate: 1,
			maxErrors: 0
		});

		expect(result).toEqual({ passed: true, failures: [] });
	});

	it('given each metric just below its threshold, when it is checked, then exactly that metric fails with the actual and required values', () => {
		const epsilon = 1e-9;

		expect(failureMetrics({ hitAt: { 1: 0.5 + epsilon } })).toEqual(['hit@1']);
		expect(failureMetrics({ hitAt: { 3: 0.75 + epsilon } })).toEqual(['hit@3']);
		expect(failureMetrics({ hitAt: { 5: 0.875 + epsilon } })).toEqual(['hit@5']);
		expect(failureMetrics({ mrr: 0.625 + epsilon })).toEqual(['mrr']);
		expect(failureMetrics({ noAnswerRate: 1 }, aggregate({ noAnswerRate: 1 - epsilon }))).toEqual([
			'noAnswerRate'
		]);
		const detail = checkRetrievalThresholds(aggregate(), { mrr: 0.7 });
		expect(detail.passed).toBe(false);
		expect(detail.failures).toEqual([
			{ metric: 'mrr', actual: 0.625, required: 0.7, reason: 'mrr 0.625 is below 0.700' }
		]);
	});

	it('given several failing metrics, when it is checked, then the failures are listed by ascending k, then mrr, then no-answer rate, then errors', () => {
		const result = checkRetrievalThresholds(aggregate({ errors: 2 }), {
			hitAt: { 5: 1, 1: 1, 3: 1 },
			mrr: 1,
			noAnswerRate: 1.0,
			maxErrors: 1
		});

		expect(result.failures.map((failure) => failure.metric)).toEqual([
			'hit@1',
			'hit@3',
			'hit@5',
			'mrr',
			'errors'
		]);
	});

	it('given a metric with no cases, when a threshold asks for it, then that is a failure and not a vacuous pass', () => {
		const empty = aggregate({
			hitAt: { 1: null, 3: null, 5: null },
			mrr: null,
			noAnswerRate: null
		});
		const result = checkRetrievalThresholds(empty, { hitAt: { 1: 0 }, mrr: 0, noAnswerRate: 0 });

		expect(result.failures.map((failure) => [failure.metric, failure.actual])).toEqual([
			['hit@1', null],
			['mrr', null],
			['noAnswerRate', null]
		]);
		expect(result.failures[0]?.reason).toContain('no cases');
	});

	it('given a threshold for a k the report did not measure, when it is checked, then it fails instead of passing silently', () => {
		const result = checkRetrievalThresholds(aggregate(), { hitAt: { 10: 0.1 } });

		expect(result.failures.map((failure) => failure.metric)).toEqual(['hit@10']);
	});

	it('given case errors, when the error budget is the default or raised, then zero errors are allowed by default and the budget is inclusive', () => {
		expect(failureMetrics({}, aggregate({ errors: 1 }))).toEqual(['errors']);
		expect(failureMetrics({ maxErrors: 1 }, aggregate({ errors: 1 }))).toEqual([]);
		expect(failureMetrics({ maxErrors: 1 }, aggregate({ errors: 2 }))).toEqual(['errors']);
		expect(checkRetrievalThresholds(aggregate({ errors: 3 }), {}).failures[0]).toMatchObject({
			metric: 'errors',
			actual: 3,
			required: 0
		});
	});

	it('given invalid thresholds, when they are checked, then a TypeError names the problem instead of ignoring it', () => {
		const bad: unknown[] = [
			{ mrr: 1.01 },
			{ mrr: -0.1 },
			{ mrr: Number.NaN },
			{ mrr: '0.5' },
			{ noAnswerRate: 2 },
			{ hitAt: { 0: 0.5 } },
			{ hitAt: { x: 0.5 } },
			{ hitAt: { 1: 1.5 } },
			{ hitAt: [0.5] },
			{ maxErrors: -1 },
			{ maxErrors: 1.5 },
			{ mmr: 0.9 },
			null,
			[]
		];

		for (const thresholds of bad) {
			expect(() =>
				checkRetrievalThresholds(aggregate(), thresholds as RetrievalThresholds)
			).toThrow(TypeError);
		}
		expect(() => checkRetrievalThresholds(null as unknown as RetrievalAggregate, {})).toThrow(
			TypeError
		);
	});

	it('given a category aggregate from a report, when it is checked, then thresholds can target one category', async () => {
		const search: EvalSearch = async (query) => (query === 'a' ? [{ id: 'd1' }] : [{ id: 'x' }]);
		const cases: EvalCase[] = [
			{ id: 'a', query: 'a', expected: ['d1'], category: 'easy' },
			{ id: 'b', query: 'b', expected: ['d1'], category: 'hard' }
		];
		const report = await runRetrievalEval({ retriever: search, cases });

		expect(checkRetrievalThresholds(report.byCategory.easy!, { mrr: 1 }).passed).toBe(true);
		expect(checkRetrievalThresholds(report.byCategory.hard!, { mrr: 1 }).passed).toBe(false);
	});
});

async function reportFor(
	table: Readonly<Record<string, ReadonlyArray<string>>>,
	cases: ReadonlyArray<EvalCase>
): Promise<RetrievalEvalReport> {
	const search: EvalSearch = async (query) =>
		(table[query] ?? []).map((id) => ({ id: `${id}#0`, documentId: id }));
	return runRetrievalEval({ retriever: search, cases });
}

const CASES: EvalCase[] = [
	{ id: 'a', query: 'a', expected: ['d1'] },
	{ id: 'b', query: 'b', expected: ['d2'] },
	{ id: 'n', query: 'n', expected: [] }
];

const BASE_TABLE = { a: ['d1', 'd9'], b: ['d9', 'd2'], n: [] };

describe('compareToBaseline', () => {
	it('given an identical run, when it is compared, then nothing regressed and it passes', async () => {
		const baseline = await reportFor(BASE_TABLE, CASES);
		const current = await reportFor(BASE_TABLE, CASES);

		expect(compareToBaseline(current, baseline)).toEqual({
			passed: true,
			regressedCases: [],
			improvedCases: [],
			missingCases: [],
			addedCases: [],
			metricRegressions: []
		});
	});

	it('given a case that falls from rank 1 to rank 2 and another that is lost, when they are compared, then both are named with their reason and ranks', async () => {
		const baseline = await reportFor(BASE_TABLE, CASES);
		const current = await reportFor({ a: ['d9', 'd1'], b: ['d9'], n: [] }, CASES);
		const result = compareToBaseline(current, baseline);

		expect(result.passed).toBe(false);
		expect(result.regressedCases).toEqual([
			{ id: 'a', reason: 'rank_dropped', baselineRank: 1, currentRank: 2 },
			{ id: 'b', reason: 'lost', baselineRank: 2, currentRank: null }
		]);
	});

	it('given a negative case that starts returning hits, when it is compared, then it regresses as an answered negative', async () => {
		const baseline = await reportFor(BASE_TABLE, CASES);
		const current = await reportFor({ ...BASE_TABLE, n: ['d1'] }, CASES);
		const result = compareToBaseline(current, baseline);

		expect(result.regressedCases).toEqual([
			{ id: 'n', reason: 'answered_negative', baselineRank: null, currentRank: null }
		]);
		expect(result.metricRegressions).toEqual([{ metric: 'noAnswerRate', baseline: 1, current: 0 }]);
	});

	it('given a negative case that already returned hits in the baseline, when it still does, then it is not a regression', async () => {
		const noisy = await reportFor({ ...BASE_TABLE, n: ['d1'] }, CASES);
		const result = compareToBaseline(noisy, noisy);

		expect(result.regressedCases).toEqual([]);
		expect(result.passed).toBe(true);
	});

	it('given a case that changes between positive and negative, when it is compared, then it is flagged as a changed case', async () => {
		const baseline = await reportFor(BASE_TABLE, CASES);
		const flipped = CASES.map((entry) => (entry.id === 'a' ? { ...entry, expected: [] } : entry));
		const current = await reportFor(BASE_TABLE, flipped);

		expect(compareToBaseline(current, baseline).regressedCases).toContainEqual({
			id: 'a',
			reason: 'case_changed',
			baselineRank: 1,
			currentRank: null
		});
	});

	it('given cases that improve, when they are compared, then they are listed as improved and do not fail the comparison', async () => {
		const baseline = await reportFor({ a: ['d9', 'd1'], b: [], n: ['d1'] }, CASES);
		const current = await reportFor(BASE_TABLE, CASES);
		const result = compareToBaseline(current, baseline);

		expect(result.improvedCases).toEqual(['a', 'b', 'n']);
		expect(result.passed).toBe(true);
	});

	it('given a baseline case missing from the current run, when it is compared, then it is reported missing and the comparison fails; a new case is only reported as added', async () => {
		const baseline = await reportFor(BASE_TABLE, CASES);
		const current = await reportFor(BASE_TABLE, [
			...CASES.filter((entry) => entry.id !== 'b'),
			{ id: 'extra', query: 'extra', expected: ['d1'] }
		]);
		const result = compareToBaseline(current, baseline);

		expect(result.missingCases).toEqual(['b']);
		expect(result.addedCases).toEqual(['extra']);
		expect(result.passed).toBe(false);
	});

	it('given a baseline case that disappears while no metric moves, when it is compared, then the comparison still fails and names the missing case', async () => {
		const twins: EvalCase[] = [
			{ id: 'a', query: 'a', expected: ['d1'] },
			{ id: 'b', query: 'b', expected: ['d1'] }
		];
		const negatives: EvalCase[] = [
			{ id: 'n1', query: 'n', expected: [] },
			{ id: 'n2', query: 'n', expected: [] }
		];
		const table = { a: ['d1'], b: ['d1'], n: [] };
		const positiveBase = await reportFor(table, twins);
		const positiveNow = await reportFor(table, twins.slice(0, 1));
		const negativeBase = await reportFor(table, negatives);
		const negativeNow = await reportFor(table, negatives.slice(0, 1));
		const positive = compareToBaseline(positiveNow, positiveBase);
		const negative = compareToBaseline(negativeNow, negativeBase);

		expect(positive.metricRegressions).toEqual([]);
		expect(positive.regressedCases).toEqual([]);
		expect(positive).toMatchObject({ passed: false, missingCases: ['b'] });
		expect(negative.metricRegressions).toEqual([]);
		expect(negative).toMatchObject({ passed: false, missingCases: ['n2'] });
	});

	it('given a case that is missed in both the baseline and the current run, when it is compared, then it is neither improved nor regressed and the comparison passes', async () => {
		const missTable = { a: ['d1'], b: ['d9'], n: [] };
		const baseline = await reportFor(missTable, CASES);
		const current = await reportFor(missTable, CASES);
		const result = compareToBaseline(current, baseline);

		expect(baseline.cases.find((entry) => entry.id === 'b')?.rank).toBeNull();
		expect(result).toEqual({
			passed: true,
			regressedCases: [],
			improvedCases: [],
			missingCases: [],
			addedCases: [],
			metricRegressions: []
		});
	});

	it('given a case that turns from negative to positive, when it is compared, then it is flagged as a changed case in that direction too', async () => {
		const baseline = await reportFor(BASE_TABLE, CASES);
		const flipped = CASES.map((entry) =>
			entry.id === 'n' ? { ...entry, expected: ['d1'] } : entry
		);
		const current = await reportFor(BASE_TABLE, flipped);

		expect(compareToBaseline(current, baseline).regressedCases).toContainEqual({
			id: 'n',
			reason: 'case_changed',
			baselineRank: null,
			currentRank: null
		});
	});

	it('given metric drops of 0.5 and 0.25, when the tolerance is below, equal to or above them, then a drop larger than the tolerance fails and an equal drop passes', async () => {
		const baseline = await reportFor({ a: ['d1'], b: ['d9', 'd2'], n: [] }, CASES);
		const current = await reportFor({ a: ['d1'], b: [], n: [] }, CASES);
		const names = (tolerance?: number) =>
			compareToBaseline(
				current,
				baseline,
				tolerance === undefined ? {} : { tolerance }
			).metricRegressions.map((entry) => entry.metric);

		expect(names()).toEqual(['hit@3', 'hit@5', 'mrr']);
		expect(names(0.49)).toEqual(['hit@3', 'hit@5']);
		expect(names(0.5)).toEqual([]);
		expect(names(0.25)).toEqual(['hit@3', 'hit@5']);
		expect(compareToBaseline(current, baseline, { tolerance: 0.5 }).regressedCases).toHaveLength(1);
	});

	it('given a report written to JSON and read back, when it is used as the baseline, then the comparison works on the plain data', async () => {
		const report = await reportFor(BASE_TABLE, CASES);
		const baseline = JSON.parse(JSON.stringify(report)) as RetrievalEvalReport;

		expect(compareToBaseline(report, baseline).passed).toBe(true);
	});

	it('given a baseline k the current report did not measure, when it is compared, then that metric counts as regressed', async () => {
		const baseline = await reportFor(BASE_TABLE, CASES);
		const current = await runRetrievalEval({
			retriever: async (query) =>
				(BASE_TABLE[query as 'a'] ?? []).map((id) => ({ id: `${id}#0`, documentId: id })),
			cases: CASES,
			ks: [1, 3]
		});

		expect(compareToBaseline(current, baseline).metricRegressions).toEqual([
			{ metric: 'hit@5', baseline: 1, current: null }
		]);
	});

	it('given a malformed baseline or a bad tolerance, when they are compared, then a TypeError is thrown', async () => {
		const report = await reportFor(BASE_TABLE, CASES);
		const bad: unknown[] = [
			null,
			{},
			{ cases: [], aggregate: null },
			{ cases: 'x', aggregate: report.aggregate },
			{
				cases: [{ id: 'a', negative: false, rank: 0, noAnswer: false }],
				aggregate: report.aggregate
			},
			{
				cases: [{ id: 'a', negative: 'no', rank: 1, noAnswer: false }],
				aggregate: report.aggregate
			}
		];

		for (const baseline of bad) {
			expect(() => compareToBaseline(report, baseline as RetrievalEvalReport)).toThrow(TypeError);
		}
		expect(() => compareToBaseline(report, report, { tolerance: -1 })).toThrow(TypeError);
		expect(() => compareToBaseline(report, report, { tolerance: Number.NaN })).toThrow(TypeError);
	});
});
