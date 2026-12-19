import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
	GOLDEN_CASES,
	GOLDEN_DOCUMENTS,
	GOLDEN_STOPWORDS,
	GOLDEN_SYNONYMS,
	createGoldenRetriever
} from '../../../lib/evals/golden.js';
import { checkRetrievalThresholds, runRetrievalEval } from '../../../lib/evals/retrieval.js';
import type { EvalSearch, RetrievalThresholds } from '../../../lib/evals/types.js';
import { createKnowledgeRetriever, memorySource } from '../../../lib/retrieval/sources.js';

const THRESHOLDS = JSON.parse(
	readFileSync(new URL('../../../../evals/retrieval-thresholds.json', import.meta.url), 'utf8')
) as RetrievalThresholds;

function countBy(category: string): number {
	return GOLDEN_CASES.filter((entry) => entry.category === category).length;
}

describe('the golden set', () => {
	it('given the fixtures, when ids are read, then document ids and case ids are unique and every expected id names a real document', () => {
		const documentIds = GOLDEN_DOCUMENTS.map((doc) => doc.id);
		const caseIds = GOLDEN_CASES.map((entry) => entry.id);

		expect(new Set(documentIds).size).toBe(documentIds.length);
		expect(new Set(caseIds).size).toBe(caseIds.length);
		for (const entry of GOLDEN_CASES) {
			for (const id of entry.expected) expect(documentIds).toContain(id);
		}
	});

	it('given the cases, when their categories are counted, then direct, paraphrase, synonym, multilingual, hard and negative cases are all present and every negative has no expected source', () => {
		expect(countBy('direct')).toBeGreaterThanOrEqual(6);
		expect(countBy('paraphrase')).toBeGreaterThanOrEqual(4);
		expect(countBy('synonym')).toBeGreaterThanOrEqual(3);
		expect(countBy('multilingual')).toBeGreaterThanOrEqual(3);
		expect(countBy('hard')).toBeGreaterThanOrEqual(2);
		expect(countBy('negative')).toBeGreaterThanOrEqual(4);
		for (const entry of GOLDEN_CASES) {
			expect(entry.expected.length === 0).toBe(entry.category === 'negative');
		}
	});

	it('given the fixtures, when their text is scanned, then no app, brand or policy name from a consumer appears', () => {
		const text = JSON.stringify([
			GOLDEN_DOCUMENTS,
			GOLDEN_CASES,
			GOLDEN_SYNONYMS,
			GOLDEN_STOPWORDS
		]);

		expect(text).not.toMatch(/queue|jw[\s-]?tabs|jehovah|kingdom|witness|zeddrix|supabase|groq/i);
	});

	it('given the golden retriever, when the golden cases run, then the aggregate and the two known lexical misses are exactly as pinned', async () => {
		const report = await runRetrievalEval({
			retriever: await createGoldenRetriever(),
			cases: GOLDEN_CASES
		});
		const byId = Object.fromEntries(report.cases.map((entry) => [entry.id, entry]));

		expect(report.aggregate.errors).toBe(0);
		expect(report.aggregate.hitAt[1]).toBeCloseTo(22 / 24, 10);
		expect(report.aggregate.hitAt[3]).toBeCloseTo(23 / 24, 10);
		expect(report.aggregate.hitAt[5]).toBeCloseTo(23 / 24, 10);
		expect(report.aggregate.mrr).toBeCloseTo((22 + 0.5) / 24, 10);
		expect(report.aggregate.noAnswerRate).toBe(1);
		expect(byId['hard-link']).toMatchObject({
			rank: 2,
			retrieved: expect.arrayContaining(['account-email'])
		});
		expect(byId['hard-stuff']?.rank).toBeNull();
		expect(report.byCategory.multilingual).toMatchObject({ hitAt: { 1: 1, 3: 1, 5: 1 }, mrr: 1 });
		expect(report.byCategory.synonym).toMatchObject({ mrr: 1 });
		expect(report.byCategory.negative).toMatchObject({ noAnswerRate: 1 });
	});

	it('given the committed thresholds, when the golden run is checked, then it passes', async () => {
		const report = await runRetrievalEval({
			retriever: await createGoldenRetriever(),
			cases: GOLDEN_CASES
		});

		expect(checkRetrievalThresholds(report.aggregate, THRESHOLDS)).toEqual({
			passed: true,
			failures: []
		});
	});

	it('given a retriever without the synonym map, when the golden run is checked, then the synonym cases drop and the committed thresholds fail', async () => {
		const plain = await createKnowledgeRetriever(memorySource(GOLDEN_DOCUMENTS), {
			bm25: { stopwords: GOLDEN_STOPWORDS, foldDiacritics: true }
		});
		const report = await runRetrievalEval({ retriever: plain, cases: GOLDEN_CASES });
		const check = checkRetrievalThresholds(report.aggregate, THRESHOLDS);

		expect(report.byCategory.synonym?.hitAt[1]).toBeLessThan(1);
		expect(check.passed).toBe(false);
	});

	it('given a retriever without stopwords, when the golden run is checked, then negative questions pick up filler-word hits and the no-answer rate fails', async () => {
		const noisy = await createKnowledgeRetriever(memorySource(GOLDEN_DOCUMENTS), {
			bm25: { synonyms: GOLDEN_SYNONYMS, foldDiacritics: true }
		});
		const report = await runRetrievalEval({ retriever: noisy, cases: GOLDEN_CASES });

		expect(report.aggregate.noAnswerRate).toBeLessThan(1);
		expect(
			checkRetrievalThresholds(report.aggregate, THRESHOLDS).failures.map((f) => f.metric)
		).toContain('noAnswerRate');
	});

	it('given a retriever that returns the right documents in reverse order, when the golden run is checked, then the rank metrics fail the committed thresholds', async () => {
		const real = await createGoldenRetriever();
		const reversed: EvalSearch = async (query, options) => {
			const hits = await real.retrieve(query, { limit: options.limit });
			return [...hits].reverse();
		};
		const report = await runRetrievalEval({ retriever: reversed, cases: GOLDEN_CASES });
		const metrics = checkRetrievalThresholds(report.aggregate, THRESHOLDS).failures.map(
			(f) => f.metric
		);

		expect(metrics).toEqual(expect.arrayContaining(['mrr']));
		expect(report.aggregate.mrr).toBeLessThan(THRESHOLDS.mrr ?? 0);
	});

	it('given the golden retriever, when it is created twice, then both runs score identically', async () => {
		const first = await runRetrievalEval({
			retriever: await createGoldenRetriever(),
			cases: GOLDEN_CASES
		});
		const second = await runRetrievalEval({
			retriever: await createGoldenRetriever(),
			cases: GOLDEN_CASES
		});

		expect(second).toEqual(first);
	});
});
