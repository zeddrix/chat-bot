import { readFile } from 'node:fs/promises';
import {
	checkRetrievalThresholds,
	compareToBaseline,
	formatRetrievalReport,
	runRetrievalEval
} from '@zeddrix/chat-bot/evals';
import type { EvalCase, RetrievalBaseline, RetrievalThresholds } from '@zeddrix/chat-bot/evals';
import { createKnowledgeRetriever, memorySource } from '@zeddrix/chat-bot/retrieval';

const cases: EvalCase[] = [
	{ id: 'export', query: 'how do I export a note', expected: ['export'] },
	{ id: 'weather', query: 'what is the weather today', expected: [] }
];

const thresholds: RetrievalThresholds = {
	hitAt: { 1: 1, 3: 1 },
	mrr: 1,
	noAnswerRate: 1,
	maxErrors: 0
};

const retriever = await createKnowledgeRetriever(
	memorySource([
		{ id: 'export', title: 'Export', content: '# Export\n\nExport a note from the menu.' },
		{ id: 'sync', title: 'Sync', content: '# Sync\n\nNotes sync when the app is online.' }
	])
);

const report = await runRetrievalEval({ retriever, cases });
const check = checkRetrievalThresholds(report.aggregate, thresholds);

const baseline = JSON.parse(await readFile('retrieval-baseline.json', 'utf8')) as RetrievalBaseline;
const comparison = compareToBaseline(report, baseline);

console.log(formatRetrievalReport(report, check, comparison));
process.exitCode = check.passed && comparison.passed ? 0 : 1;
