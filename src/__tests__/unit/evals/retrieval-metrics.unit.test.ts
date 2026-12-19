import { describe, expect, it } from 'vitest';
import { DEFAULT_RETRIEVAL_KS, runRetrievalEval } from '../../../lib/evals/retrieval.js';
import type { EvalCase, EvalHit, EvalSearch } from '../../../lib/evals/types.js';
import type { RetrievalHit, Retriever } from '../../../lib/retrieval/types.js';

function hitsFor(ids: ReadonlyArray<string>): EvalHit[] {
	return ids.map((id) => ({ id: `${id}#0`, documentId: id }));
}

function scripted(table: Readonly<Record<string, ReadonlyArray<string>>>): EvalSearch {
	return async (query) => hitsFor(table[query] ?? []);
}

function positive(id: string, expected: string[], category?: string): EvalCase {
	return { id, query: id, expected, ...(category ? { category } : {}) };
}

function ranked(prefix: number): string[] {
	return ['d1', 'd2', 'd3', 'd4', 'd5', 'd6'].slice(0, prefix);
}

describe('runRetrievalEval ranks and hit@k', () => {
	it('given the expected source at rank 1 to 6, when hit@1, hit@3 and hit@5 are scored, then each k flips exactly at its own boundary', async () => {
		const search = scripted({
			r1: ranked(6),
			r2: ranked(6),
			r3: ranked(6),
			r4: ranked(6),
			r5: ranked(6),
			r6: ranked(6)
		});
		const report = await runRetrievalEval({
			retriever: search,
			cases: [
				positive('r1', ['d1']),
				positive('r2', ['d2']),
				positive('r3', ['d3']),
				positive('r4', ['d4']),
				positive('r5', ['d5']),
				positive('r6', ['d6'])
			]
		});
		const byId = Object.fromEntries(report.cases.map((entry) => [entry.id, entry]));

		expect(report.ks).toEqual([1, 3, 5]);
		expect(report.limit).toBe(5);
		expect(byId.r1).toMatchObject({
			rank: 1,
			hitAt: { 1: true, 3: true, 5: true },
			reciprocalRank: 1
		});
		expect(byId.r2).toMatchObject({
			rank: 2,
			hitAt: { 1: false, 3: true, 5: true },
			reciprocalRank: 0.5
		});
		expect(byId.r3).toMatchObject({ rank: 3, hitAt: { 1: false, 3: true, 5: true } });
		expect(byId.r4).toMatchObject({
			rank: 4,
			hitAt: { 1: false, 3: false, 5: true },
			reciprocalRank: 0.25
		});
		expect(byId.r5).toMatchObject({
			rank: 5,
			hitAt: { 1: false, 3: false, 5: true },
			reciprocalRank: 0.2
		});
		expect(byId.r6).toMatchObject({
			rank: null,
			hitAt: { 1: false, 3: false, 5: false },
			reciprocalRank: 0,
			noAnswer: false
		});
		expect(report.aggregate.hitAt).toEqual({ 1: 1 / 6, 3: 3 / 6, 5: 5 / 6 });
	});

	it('given ranks 1, 2, 4 and a miss, when MRR is computed, then it is the mean of the reciprocal ranks over all positive cases', async () => {
		const report = await runRetrievalEval({
			retriever: scripted({ a: ranked(4), b: ranked(4), c: ranked(4), d: ['x1', 'x2'] }),
			cases: [
				positive('a', ['d1']),
				positive('b', ['d2']),
				positive('c', ['d4']),
				positive('d', ['d1'])
			]
		});

		expect(report.aggregate.mrr).toBe((1 + 0.5 + 0.25 + 0) / 4);
		expect(report.aggregate.positives).toBe(4);
	});

	it('given a result list shorter than k, when hit@10 is scored, then a rank inside the list still counts and the rest is a clean miss', async () => {
		const report = await runRetrievalEval({
			retriever: scripted({ short: ['d1', 'd2'], none: [] }),
			cases: [positive('short', ['d2']), positive('none', ['d2'])],
			ks: [1, 10]
		});

		expect(report.limit).toBe(10);
		expect(report.cases[0]).toMatchObject({ rank: 2, hitAt: { 1: false, 10: true } });
		expect(report.cases[1]).toMatchObject({
			rank: null,
			hitAt: { 1: false, 10: false },
			noAnswer: true
		});
		expect(report.aggregate.hitAt).toEqual({ 1: 0, 10: 0.5 });
	});

	it('given an empty result for a positive case, when it is scored, then it is a miss with zero reciprocal rank and is not an error', async () => {
		const report = await runRetrievalEval({
			retriever: scripted({}),
			cases: [positive('only', ['d1'])]
		});

		expect(report.cases[0]).toMatchObject({
			rank: null,
			reciprocalRank: 0,
			retrieved: [],
			noAnswer: true
		});
		expect(report.cases[0]?.error).toBeUndefined();
		expect(report.aggregate).toMatchObject({ errors: 0, mrr: 0, hitAt: { 1: 0, 3: 0, 5: 0 } });
	});

	it('given several chunks of one document, when ranks are computed, then the chunks collapse to their document in first-seen order', async () => {
		const search: EvalSearch = async () => [
			{ id: 'd1#0', documentId: 'd1' },
			{ id: 'd1#1', documentId: 'd1' },
			{ id: 'd1#2', documentId: 'd1' },
			{ id: 'd2#0', documentId: 'd2' }
		];
		const report = await runRetrievalEval({ retriever: search, cases: [positive('q', ['d2'])] });

		expect(report.cases[0]).toMatchObject({ retrieved: ['d1', 'd2'], rank: 2 });
	});

	it('given hits without a document id, when ranks are computed, then the hit id is the source id', async () => {
		const search: EvalSearch = async () => [{ id: 'plain-1' }, { id: 'plain-2' }];
		const report = await runRetrievalEval({
			retriever: search,
			cases: [positive('q', ['plain-2'])]
		});

		expect(report.cases[0]).toMatchObject({ retrieved: ['plain-1', 'plain-2'], rank: 2 });
	});

	it('given two expected sources both retrieved, when the rank is computed, then the best ranked one decides it', async () => {
		const report = await runRetrievalEval({
			retriever: scripted({ q: ['d9', 'd3', 'd2'] }),
			cases: [positive('q', ['d2', 'd3'])]
		});

		expect(report.cases[0]?.rank).toBe(2);
	});

	it('given a limit below the longest k, when more hits than the limit come back, then only the first limit hits count', async () => {
		const seen: number[] = [];
		const search: EvalSearch = async (_query, options) => {
			seen.push(options.limit);
			return hitsFor(ranked(6));
		};
		const report = await runRetrievalEval({
			retriever: search,
			cases: [positive('q', ['d3'])],
			ks: [1, 5],
			limit: 2
		});

		expect(seen).toEqual([2]);
		expect(report.cases[0]).toMatchObject({ retrieved: ['d1', 'd2'], rank: null });
	});
});

describe('runRetrievalEval defaults', () => {
	it('given no ks, when the eval runs, then it uses the exported default ks 1, 3 and 5 as its limit and its metric keys', async () => {
		const report = await runRetrievalEval({
			retriever: scripted({ q: ['d1'] }),
			cases: [positive('q', ['d1'])]
		});

		expect(DEFAULT_RETRIEVAL_KS).toEqual([1, 3, 5]);
		expect(report.ks).toEqual([...DEFAULT_RETRIEVAL_KS]);
		expect(report.limit).toBe(Math.max(...DEFAULT_RETRIEVAL_KS));
		expect(Object.keys(report.aggregate.hitAt).map(Number)).toEqual([...DEFAULT_RETRIEVAL_KS]);
	});
});

describe('runRetrievalEval negative cases and score floor', () => {
	it('given negative cases, when the retriever returns nothing for one and something for another, then the no-answer rate counts only the empty one and no hit metric includes them', async () => {
		const report = await runRetrievalEval({
			retriever: scripted({ clean: [], noisy: ['d1'], found: ['d1'] }),
			cases: [
				{ id: 'clean', query: 'clean', expected: [] },
				{ id: 'noisy', query: 'noisy', expected: [] },
				positive('found', ['d1'])
			]
		});

		expect(report.cases[0]).toMatchObject({ negative: true, noAnswer: true, rank: null });
		expect(report.cases[1]).toMatchObject({ negative: true, noAnswer: false, rank: null });
		expect(report.aggregate).toMatchObject({
			cases: 3,
			positives: 1,
			negatives: 2,
			noAnswerRate: 0.5,
			mrr: 1,
			hitAt: { 1: 1, 3: 1, 5: 1 }
		});
	});

	it('given a score floor, when a hit scores exactly the floor, below it, or has no score, then only the below-floor hit is dropped', async () => {
		const search: EvalSearch = async () => [
			{ id: 'a#0', documentId: 'a', score: 1.99 },
			{ id: 'b#0', documentId: 'b', score: 2 },
			{ id: 'c#0', documentId: 'c' },
			{ id: 'd#0', documentId: 'd', score: 5 }
		];
		const report = await runRetrievalEval({
			retriever: search,
			cases: [positive('q', ['d'])],
			minScore: 2
		});

		expect(report.cases[0]).toMatchObject({ retrieved: ['b', 'c', 'd'], rank: 3 });
	});

	it('given a negative case whose only hits are below the score floor, when it is scored, then it counts as a no-answer', async () => {
		const search: EvalSearch = async () => [{ id: 'a#0', documentId: 'a', score: 0.4 }];
		const report = await runRetrievalEval({
			retriever: search,
			cases: [{ id: 'n', query: 'n', expected: [] }],
			minScore: 1
		});

		expect(report.cases[0]).toMatchObject({ noAnswer: true, retrieved: [] });
		expect(report.aggregate.noAnswerRate).toBe(1);
	});
});

describe('runRetrievalEval failures, categories and shape', () => {
	it('given a search that throws, returns a non-array or returns a malformed hit, when the cases run, then each is an error case counted as a miss and the others still run', async () => {
		const search: EvalSearch = async (query) => {
			if (query === 'throws') throw new Error('backend down');
			if (query === 'string') return 'nope' as unknown as EvalHit[];
			if (query === 'bad') return [{ nope: true } as unknown as EvalHit];
			return hitsFor(['d1']);
		};
		const report = await runRetrievalEval({
			retriever: search,
			cases: [
				positive('throws', ['d1']),
				positive('string', ['d1']),
				positive('bad', ['d1']),
				{ id: 'neg-throws', query: 'throws', expected: [] },
				positive('ok', ['d1'])
			]
		});

		expect(report.cases[0]).toMatchObject({ error: 'backend down', rank: null, noAnswer: false });
		expect(report.cases[1]?.error).toBeTruthy();
		expect(report.cases[2]?.error).toBeTruthy();
		expect(report.cases[3]).toMatchObject({ error: 'backend down', noAnswer: false });
		expect(report.cases[4]).toMatchObject({ rank: 1 });
		expect(report.cases[4]?.error).toBeUndefined();
		expect(report.aggregate).toMatchObject({
			errors: 4,
			positives: 4,
			negatives: 1,
			noAnswerRate: 0
		});
		expect(report.aggregate.hitAt[1]).toBe(1 / 4);
	});

	it('given a thrown value that is not an Error, when the case runs, then the error text is a fixed message', async () => {
		const search: EvalSearch = async () => {
			throw 'secret-string';
		};
		const report = await runRetrievalEval({ retriever: search, cases: [positive('q', ['d1'])] });

		expect(report.cases[0]?.error).toBe('retrieval failed');
	});

	it('given a retriever object, when the cases run, then retrieve is called as a method with the limit and the retriever name is not needed', async () => {
		const calls: Array<{ query: string; limit: number | undefined }> = [];
		const retriever: Retriever & { tag: string } = {
			name: 'fake',
			tag: 'kept',
			async retrieve(query, options) {
				calls.push({ query, limit: options?.limit });
				const hit: RetrievalHit = {
					id: 'd1#0',
					documentId: 'd1',
					title: this.tag,
					headings: [],
					text: 't',
					score: 1
				};
				return [hit];
			}
		};
		const report = await runRetrievalEval({ retriever, cases: [positive('q', ['d1'])] });

		expect(calls).toEqual([{ query: 'q', limit: 5 }]);
		expect(report.cases[0]).toMatchObject({ rank: 1 });
		expect(report.cases[0]?.error).toBeUndefined();
	});

	it('given cases with and without categories, when the report is built, then each category has its own aggregate and uncategorised cases only count in the total', async () => {
		const report = await runRetrievalEval({
			retriever: scripted({ a: ['d1'], b: ['x'], c: ['d1'], n: [] }),
			cases: [
				positive('a', ['d1'], 'direct'),
				positive('b', ['d1'], 'direct'),
				positive('c', ['d1']),
				{ id: 'n', query: 'n', expected: [], category: 'negative' }
			]
		});

		expect(Object.keys(report.byCategory)).toEqual(['direct', 'negative']);
		expect(report.byCategory.direct).toMatchObject({
			cases: 2,
			positives: 2,
			mrr: 0.5,
			hitAt: { 1: 0.5 }
		});
		expect(report.byCategory.negative).toMatchObject({
			cases: 1,
			negatives: 1,
			noAnswerRate: 1,
			mrr: null
		});
		expect(report.aggregate.cases).toBe(4);
	});

	it('given no cases, when the eval runs, then every rate is null rather than a vacuous perfect score', async () => {
		const report = await runRetrievalEval({ retriever: scripted({}), cases: [] });

		expect(report.cases).toEqual([]);
		expect(report.aggregate).toEqual({
			cases: 0,
			positives: 0,
			negatives: 0,
			errors: 0,
			hitAt: { 1: null, 3: null, 5: null },
			mrr: null,
			noAnswerRate: null
		});
	});

	it('given unsorted and repeated ks, when the eval runs, then they are sorted and de-duplicated', async () => {
		const report = await runRetrievalEval({
			retriever: scripted({ q: ['d1'] }),
			cases: [positive('q', ['d1'])],
			ks: [5, 1, 3, 3]
		});

		expect(report.ks).toEqual([1, 3, 5]);
	});

	it('given the same inputs twice, when the eval runs twice, then the reports are identical and the inputs are untouched', async () => {
		const cases = Object.freeze([
			Object.freeze({ id: 'q', query: 'q', expected: Object.freeze(['d2']) })
		]);
		const search = scripted({ q: ['d1', 'd2'] });
		const first = await runRetrievalEval({ retriever: search, cases });
		const second = await runRetrievalEval({ retriever: search, cases });

		expect(second).toEqual(first);
		expect(first.cases[0]?.expected).toEqual(['d2']);
	});

	it('given several cases, when the eval runs, then the cases are searched one at a time in the given order', async () => {
		const order: string[] = [];
		let active = 0;
		let overlapped = false;
		const search: EvalSearch = async (query) => {
			active += 1;
			if (active > 1) overlapped = true;
			order.push(query);
			await Promise.resolve();
			await Promise.resolve();
			active -= 1;
			return [];
		};
		await runRetrievalEval({
			retriever: search,
			cases: [positive('one', ['d']), positive('two', ['d']), positive('three', ['d'])]
		});

		expect(order).toEqual(['one', 'two', 'three']);
		expect(overlapped).toBe(false);
	});

	it('given invalid options, when the eval is started, then it throws a TypeError before any search', async () => {
		const search: EvalSearch = async () => {
			throw new Error('must not run');
		};
		const good = [positive('q', ['d1'])];
		const bad: Array<Parameters<typeof runRetrievalEval>[0]> = [
			{ retriever: 'nope' as unknown as EvalSearch, cases: good },
			{ retriever: {} as unknown as EvalSearch, cases: good },
			{ retriever: search, cases: 'x' as unknown as EvalCase[] },
			{ retriever: search, cases: [positive('q', ['d1']), positive('q', ['d2'])] },
			{ retriever: search, cases: [{ id: '', query: 'q', expected: [] }] },
			{ retriever: search, cases: [{ id: 'a', query: 1 as unknown as string, expected: [] }] },
			{ retriever: search, cases: [{ id: 'a', query: 'q', expected: [''] }] },
			{
				retriever: search,
				cases: [{ id: 'a', query: 'q', expected: 'd1' as unknown as string[] }]
			},
			{ retriever: search, cases: good, ks: [] },
			{ retriever: search, cases: good, ks: [0] },
			{ retriever: search, cases: good, ks: [1.5] },
			{ retriever: search, cases: good, limit: 0 },
			{ retriever: search, cases: good, limit: 1.5 },
			{ retriever: search, cases: good, minScore: Number.NaN },
			{ retriever: search, cases: good, minScore: '1' as unknown as number },
			null as unknown as Parameters<typeof runRetrievalEval>[0]
		];

		for (const options of bad) {
			await expect(runRetrievalEval(options)).rejects.toBeInstanceOf(TypeError);
		}
	});
});
