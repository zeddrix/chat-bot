import { describe, expect, expectTypeOf, it } from 'vitest';
import { createGroundedAsk, runAnswerEval } from '../../../lib/evals/answers.js';
import {
	checkRetrievalThresholds,
	compareToBaseline,
	runRetrievalEval
} from '../../../lib/evals/retrieval.js';
import type {
	AnswerCaseResult,
	AnswerCheckName,
	AnswerCheckTally,
	AnswerEvalAggregate,
	AnswerEvalOptions,
	AnswerEvalReport,
	BaselineComparison,
	BaselineOptions,
	CaseRegression,
	CaseRegressionReason,
	EvalCase,
	MetricRegression,
	RetrievalBaseline,
	RetrievalBaselineCase,
	RetrievalCaseResult,
	RetrievalEvalOptions,
	ThresholdCheck,
	ThresholdFailure
} from '../../../lib/evals/types.js';
import { assertEvalCases, isRecord } from '../../../lib/evals/util.js';
import type { GroundedAskOptions } from '../../../lib/evals/answers.js';
import type { ChatProvider } from '../../../lib/providers/types.js';
import type { Retriever } from '../../../lib/retrieval/types.js';

describe('isRecord and assertEvalCases', () => {
	it('given plain objects, arrays, null and primitives, when isRecord is asked, then only a non-array object is a record', () => {
		expect(isRecord({})).toBe(true);
		expect(isRecord({ a: 1 })).toBe(true);
		expect(isRecord([])).toBe(false);
		expect(isRecord(null)).toBe(false);
		expect(isRecord('x')).toBe(false);
		expect(isRecord(undefined)).toBe(false);
	});

	it('given a valid case list, when it is asserted, then the same list comes back', () => {
		const cases: EvalCase[] = [
			{ id: 'a', query: 'q', expected: ['d1'], category: 'direct' },
			{ id: 'b', query: '', expected: [] }
		];

		expect(assertEvalCases(cases)).toBe(cases);
	});

	it('given a malformed or duplicated case list, when it is asserted, then a TypeError is thrown', () => {
		const bad: unknown[] = [
			null,
			'x',
			[null],
			[{ id: 'a', query: 'q' }],
			[{ id: 'a', query: 'q', expected: [1] }],
			[{ id: 'a', query: 'q', expected: [], category: 5 }],
			[
				{ id: 'a', query: 'q', expected: [] },
				{ id: 'a', query: 'r', expected: [] }
			]
		];

		for (const cases of bad) expect(() => assertEvalCases(cases)).toThrow(TypeError);
	});
});

describe('the public eval types', () => {
	it('given values built from the retrieval types, when they flow through the runner, the checker and the comparison, then they carry the documented fields', async () => {
		const options: RetrievalEvalOptions = {
			retriever: async () => [{ id: 'd1#0', documentId: 'd1', score: 1 }],
			cases: [
				{ id: 'a', query: 'a', expected: ['d1'] },
				{ id: 'n', query: 'n', expected: [] }
			],
			ks: [1],
			limit: 3,
			minScore: 0.5
		};
		const report = await runRetrievalEval(options);
		const first: RetrievalCaseResult = report.cases[0]!;
		const baselineCase: RetrievalBaselineCase = report.cases[0]!;
		const baseline: RetrievalBaseline = report;
		const tolerance: BaselineOptions = { tolerance: 0 };
		const comparison: BaselineComparison = compareToBaseline(report, baseline, tolerance);
		const check: ThresholdCheck = checkRetrievalThresholds(report.aggregate, {
			mrr: 1,
			noAnswerRate: 1
		});
		const failure: ThresholdFailure = check.failures[0]!;
		const reason: CaseRegressionReason = 'rank_dropped';
		const regression: CaseRegression = { id: 'a', reason, baselineRank: 1, currentRank: 2 };
		const metric: MetricRegression = { metric: 'mrr', baseline: 1, current: null };

		expect(first).toMatchObject({ id: 'a', rank: 1, negative: false });
		expect(baselineCase.id).toBe('a');
		expect(comparison.passed).toBe(true);
		expect(check.passed).toBe(false);
		expect(failure).toMatchObject({ metric: 'noAnswerRate', actual: 0, required: 1 });
		expect(regression.reason).toBe('rank_dropped');
		expect(metric.current).toBeNull();
		expectTypeOf<CaseRegressionReason>().toEqualTypeOf<
			'lost' | 'rank_dropped' | 'answered_negative' | 'case_changed'
		>();
		expectTypeOf<ThresholdCheck['failures']>().toEqualTypeOf<ThresholdFailure[]>();
	});

	it('given values built from the answer types, when they flow through the runner, then they carry the documented fields', async () => {
		const options: AnswerEvalOptions = {
			ask: () => ({
				text: 'ok [1]',
				sources: [{ id: 'd1#0', documentId: 'd1' }],
				retrieved: [{ id: 'd1#0' }]
			}),
			cases: [{ id: 'a', query: 'a', expected: ['d1'] }],
			refusalMarkers: ["I don't know."],
			leakMarkers: ['secret']
		};
		const report: AnswerEvalReport = await runAnswerEval(options);
		const result: AnswerCaseResult = report.cases[0]!;
		const aggregate: AnswerEvalAggregate = report.aggregate;
		const name: AnswerCheckName = 'noSystemLeak';
		const tally: AnswerCheckTally = aggregate.checks[name]!;
		const retriever: Retriever = { name: 'r', retrieve: async () => [] };
		const provider: ChatProvider = {
			name: 'fake',
			generate: async () => ({ text: '', provider: 'fake', model: 'm' })
		};
		const askOptions: GroundedAskOptions = {
			retriever,
			provider,
			allowPaid: 'fake',
			grounding: {},
			limit: 2,
			minScore: 0
		};

		expect(result).toMatchObject({ id: 'a', passed: true, negative: false });
		expect(aggregate).toMatchObject({ cases: 1, passed: 1, passRate: 1 });
		expect(tally).toEqual({ applicable: 1, passed: 1, rate: 1 });
		expect(typeof createGroundedAsk(askOptions)).toBe('function');
		expectTypeOf<AnswerCheckName>().toEqualTypeOf<
			'citedSubsetOfRetrieved' | 'expectedSourceCited' | 'refusedWhenUnanswerable' | 'noSystemLeak'
		>();
	});
});
