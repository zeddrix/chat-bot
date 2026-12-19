import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import * as evals from '../../../lib/evals/index.js';
import * as server from '../../../lib/server.js';
import * as core from '../../../lib/core/index.js';
import * as grounding from '../../../lib/grounding/index.js';
import * as retrieval from '../../../lib/retrieval/index.js';
import * as tools from '../../../lib/tools/index.js';
import { detectPromptInjection, sanitizeMessage } from '../../../lib/server/security.js';

const ROOT = new URL('../../../../', import.meta.url);

function readText(path: string): string {
	return readFileSync(new URL(path, ROOT), 'utf8');
}

interface PackageJson {
	exports: Record<string, unknown>;
	scripts: Record<string, string>;
}

const EVALS_RUNTIME = [
	'ANSWER_EVAL_ALLOW_ENV',
	'ANSWER_EVAL_COST_WARNING',
	'AnswerEvalOptInError',
	'DEFAULT_RETRIEVAL_KS',
	'GOLDEN_CASES',
	'GOLDEN_DOCUMENTS',
	'GOLDEN_STOPWORDS',
	'GOLDEN_SYNONYMS',
	'checkRetrievalThresholds',
	'compareToBaseline',
	'createGoldenRetriever',
	'createGroundedAsk',
	'formatAnswerReport',
	'formatRetrievalReport',
	'runAnswerEval',
	'runAnswerEvalCli',
	'runRetrievalEval',
	'runRetrievalEvalCli'
];

describe('the ./evals entry', () => {
	it('given the evals barrel, when its runtime names are listed, then they are exactly the documented set', () => {
		expect(Object.keys(evals).sort()).toEqual([...EVALS_RUNTIME].sort());
		expect(evals.DEFAULT_RETRIEVAL_KS).toEqual([1, 3, 5]);
	});

	it('given the other package entries, when their runtime names are listed, then none of them gained an evals name', () => {
		for (const entry of [server, core, grounding, retrieval, tools]) {
			for (const name of EVALS_RUNTIME) expect(Object.keys(entry)).not.toContain(name);
		}
	});

	it('given the frozen server surface, when it is imported, then the three legacy functions are still the same functions', () => {
		expect(server.sanitizeMessage).toBe(sanitizeMessage);
		expect(server.detectPromptInjection).toBe(detectPromptInjection);
		expect(typeof server.buildSystemPrompt).toBe('function');
		expect(typeof server.createChatHandler).toBe('function');
	});

	it('given package.json, when the exports map is read, then ./evals points at the packaged files and every earlier entry stays', () => {
		const pkg = JSON.parse(readText('package.json')) as PackageJson;

		expect(pkg.exports['./evals']).toStrictEqual({
			types: './dist/evals/index.d.ts',
			default: './dist/evals/index.js'
		});
		expect(Object.keys(pkg.exports)).toEqual([
			'.',
			'./server',
			'./core',
			'./providers',
			'./retrieval',
			'./grounding',
			'./tools',
			'./limiters',
			'./sveltekit',
			'./evals',
			'./stream'
		]);
	});

	it('given package.json, when the eval scripts are read, then eval:retrieval builds, runs the thresholds file and eval:answers builds and runs only its guarded script', () => {
		const pkg = JSON.parse(readText('package.json')) as PackageJson;
		const thresholds = JSON.parse(readText('evals/retrieval-thresholds.json')) as Record<
			string,
			unknown
		>;

		expect(pkg.scripts['eval:retrieval']).toBe(
			'pnpm package && node scripts/eval-retrieval.mjs --thresholds evals/retrieval-thresholds.json'
		);
		expect(pkg.scripts['eval:answers']).toBe('pnpm package && node scripts/eval-answers.mjs');
		expect(Object.keys(thresholds).sort()).toEqual(['hitAt', 'maxErrors', 'mrr', 'noAnswerRate']);
		expect(readText('scripts/eval-answers.mjs')).not.toMatch(/GROQ|OPENAI|ANTHROPIC|API_KEY/);
		expect(readText('scripts/eval-retrieval.mjs')).not.toMatch(/process\.env/);
	});

	it('given the CI workflow, when its steps are read, then the retrieval eval runs after the package step and the paid answer eval never runs', () => {
		const workflow = parse(readText('.github/workflows/ci.yml')) as {
			jobs: Record<string, { steps: Array<{ run?: string }> }>;
		};
		const commands = Object.values(workflow.jobs)
			.flatMap((job) => job.steps)
			.map((step) => step.run?.trim())
			.filter(Boolean);

		expect(commands).toContain('pnpm eval:retrieval');
		expect(commands.indexOf('pnpm eval:retrieval')).toBeGreaterThan(
			commands.indexOf('pnpm package')
		);
		expect(commands.some((command) => command?.includes('eval:answers'))).toBe(false);
	});
});
