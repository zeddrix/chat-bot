import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ANSWER_EVAL_COST_WARNING, runAnswerEval } from '../../../lib/evals/answers.js';
import {
	ANSWER_EVAL_ALLOW_ENV,
	runAnswerEvalCli,
	runRetrievalEvalCli
} from '../../../lib/evals/cli.js';
import type { EvalCliIo } from '../../../lib/evals/cli.js';
import { GOLDEN_CASES, createGoldenRetriever } from '../../../lib/evals/golden.js';
import { formatAnswerReport, formatRetrievalReport } from '../../../lib/evals/report.js';
import {
	checkRetrievalThresholds,
	compareToBaseline,
	runRetrievalEval
} from '../../../lib/evals/retrieval.js';
import type { RetrievalEvalReport } from '../../../lib/evals/types.js';
import type { ChatProvider, ProviderRequest } from '../../../lib/providers/types.js';

const THRESHOLD_FILE = readFileSync(
	new URL('../../../../evals/retrieval-thresholds.json', import.meta.url),
	'utf8'
);

function harness(files: Record<string, string> = {}, extra: Partial<EvalCliIo> = {}) {
	const out: string[] = [];
	const err: string[] = [];
	const io: EvalCliIo = {
		out: (text) => out.push(text),
		err: (text) => err.push(text),
		readText: async (path) => {
			const text = files[path];
			if (text === undefined) throw new Error('missing file');
			return text;
		},
		...extra
	};
	return { io, out, err };
}

describe('runRetrievalEvalCli', () => {
	it('given the committed thresholds, when the CLI runs the golden set, then it prints the table, the cases to look at and a passing verdict and exits 0', async () => {
		const { io, out, err } = harness({ 't.json': THRESHOLD_FILE });
		const code = await runRetrievalEvalCli(['--thresholds', 't.json'], io);
		const text = out.join('\n');

		expect(code).toBe(0);
		expect(err).toEqual([]);
		expect(text).toContain('Retrieval eval: 29 cases (24 positive, 5 negative), ks 1,3,5, limit 5');
		expect(text).toMatch(/hit@1\s+0\.917/);
		expect(text).toMatch(/mrr\s+0\.938/);
		expect(text).toMatch(/noAnswerRate\s+1\.000/);
		expect(text).toContain('hard-link');
		expect(text).toContain('hard-stuff');
		expect(text).toContain('Thresholds: PASS');
	});

	it('given a threshold above the measured value, when the CLI runs, then it exits 1 and says which metric fell short and by how much', async () => {
		const { io, out } = harness({ 't.json': JSON.stringify({ mrr: 0.99, hitAt: { 1: 0.5 } }) });
		const code = await runRetrievalEvalCli(['--thresholds', 't.json'], io);

		expect(code).toBe(1);
		expect(out.join('\n')).toContain('Thresholds: FAIL');
		expect(out.join('\n')).toContain('mrr 0.938 is below 0.990');
	});

	it('given a threshold exactly equal to a measured rate, when the CLI runs, then equal passes', async () => {
		const exact = JSON.stringify({
			hitAt: { 1: 22 / 24, 3: 23 / 24 },
			mrr: 22.5 / 24,
			noAnswerRate: 1
		});
		const above = JSON.stringify({ hitAt: { 1: 22 / 24 + 1e-9 } });

		expect(
			await runRetrievalEvalCli(['--thresholds', 'e.json'], harness({ 'e.json': exact }).io)
		).toBe(0);
		expect(
			await runRetrievalEvalCli(['--thresholds', 'a.json'], harness({ 'a.json': above }).io)
		).toBe(1);
	});

	it('given no thresholds, when the CLI runs, then it prints the report with no verdict and exits 0', async () => {
		const { io, out } = harness();

		expect(await runRetrievalEvalCli([], io)).toBe(0);
		expect(out.join('\n')).not.toContain('Thresholds:');
		expect(out.join('\n')).not.toContain('Baseline:');
	});

	it('given --json, when the CLI runs, then stdout is exactly the parseable report', async () => {
		const { io, out } = harness();
		const code = await runRetrievalEvalCli(['--json'], io);
		const parsed = JSON.parse(out.join('\n')) as RetrievalEvalReport;
		const expected = await runRetrievalEval({
			retriever: await createGoldenRetriever(),
			cases: GOLDEN_CASES
		});

		expect(code).toBe(0);
		expect(out).toHaveLength(1);
		expect(parsed).toEqual(JSON.parse(JSON.stringify(expected)));
	});

	it('given a baseline written from a run, when the CLI compares against it, then it passes, and a baseline that was better on one case fails and names that case', async () => {
		const json = harness();
		await runRetrievalEvalCli(['--json'], json.io);
		const baseline = JSON.parse(json.out.join('\n')) as RetrievalEvalReport;
		const better = structuredClone(baseline);
		const lost = better.cases.find((entry) => entry.id === 'hard-stuff');
		if (lost) lost.rank = 1;
		better.aggregate.mrr = 1;

		const same = harness({ 'b.json': JSON.stringify(baseline) });
		const worse = harness({ 'b.json': JSON.stringify(better) });

		expect(await runRetrievalEvalCli(['--baseline', 'b.json'], same.io)).toBe(0);
		expect(same.out.join('\n')).toContain('Baseline: PASS');
		expect(await runRetrievalEvalCli(['--baseline', 'b.json'], worse.io)).toBe(1);
		expect(worse.out.join('\n')).toContain('Baseline: FAIL');
		expect(worse.out.join('\n')).toContain('regressed hard-stuff: lost');
		expect(worse.out.join('\n')).toMatch(/mrr fell from 1\.000 to 0\.938/);
	});

	it('given a baseline that was worse on one case, when the CLI compares against it, then it passes and lists that case as improved', async () => {
		const json = harness();
		await runRetrievalEvalCli(['--json'], json.io);
		const baseline = JSON.parse(json.out.join('\n')) as RetrievalEvalReport;
		const worse = structuredClone(baseline);
		const target = worse.cases.find((entry) => entry.id === 'hard-link');
		if (target) target.rank = 3;
		const { io, out } = harness({ 'b.json': JSON.stringify(worse) });

		expect(await runRetrievalEvalCli(['--baseline', 'b.json'], io)).toBe(0);
		expect(out.join('\n')).toContain('Baseline: PASS');
		expect(out.join('\n')).toContain('  improved hard-link');
	});

	it('given bad arguments or unreadable files, when the CLI runs, then it exits 2, prints the problem on stderr and nothing on stdout', async () => {
		const attempts: Array<[string[], Record<string, string>]> = [
			[['--nope'], {}],
			[['--thresholds'], {}],
			[['--thresholds', '--json'], {}],
			[['--thresholds', 'missing.json'], {}],
			[['--thresholds', 'bad.json'], { 'bad.json': '{not json' }],
			[['--thresholds', 't.json'], { 't.json': JSON.stringify({ mmr: 0.9 }) }],
			[['--thresholds', 't.json'], { 't.json': JSON.stringify({ mrr: 7 }) }],
			[['--baseline', 'b.json'], { 'b.json': JSON.stringify({ cases: 1 }) }]
		];

		for (const [argv, files] of attempts) {
			const { io, out, err } = harness(files);
			expect(await runRetrievalEvalCli(argv, io), argv.join(' ')).toBe(2);
			expect(out).toEqual([]);
			expect(err).toHaveLength(1);
		}
	});

	it('given a valued flag with no value or followed by another flag, when the CLI runs, then the message says the flag needs a value, and an unknown flag is named', async () => {
		const run = async (argv: string[]) => {
			const { io, err } = harness();
			await runRetrievalEvalCli(argv, io);
			return err.join('\n');
		};

		expect(await run(['--thresholds'])).toBe('--thresholds needs a value');
		expect(await run(['--baseline', '--json'])).toBe('--baseline needs a value');
		expect(await run(['--bogus'])).toBe('unknown argument --bogus');
	});
});

function fakeModule(name = 'fake') {
	const requests: ProviderRequest[] = [];
	const provider: ChatProvider = {
		name,
		generate: vi.fn(async (request: ProviderRequest) => {
			requests.push(request);
			const last = request.messages[request.messages.length - 1]?.content ?? '';
			return {
				text: last.includes('<document ') ? 'According to the help article [1].' : "I don't know.",
				provider: name,
				model: 'fake-model'
			};
		})
	};
	const loadProvider = vi.fn(async (path: string) => {
		if (path === 'broken.mjs') throw new Error('cannot load');
		return provider;
	});
	return { provider, loadProvider };
}

describe('runAnswerEvalCli opt-in guard', () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it('given neither the flag nor the env name, when the CLI runs, then it prints the cost warning, refuses with exit 2 and never loads or calls a provider', async () => {
		const { provider, loadProvider } = fakeModule();
		const { io, out, err } = harness({}, { loadProvider, env: {} });
		const code = await runAnswerEvalCli(['--provider-module', 'p.mjs'], io);

		expect(code).toBe(2);
		expect(err[0]).toBe(ANSWER_EVAL_COST_WARNING);
		expect(err.join('\n')).toContain('refusing to run');
		expect(err.join('\n')).toContain(ANSWER_EVAL_ALLOW_ENV);
		expect(out).toEqual([]);
		expect(loadProvider).not.toHaveBeenCalled();
		expect(provider.generate).not.toHaveBeenCalled();
	});

	it('given an environment variable set in the process but not passed in, when the CLI runs, then the library does not read it and still refuses', async () => {
		vi.stubEnv(ANSWER_EVAL_ALLOW_ENV, 'fake');
		const { loadProvider } = fakeModule();
		const { io } = harness({}, { loadProvider });

		expect(await runAnswerEvalCli(['--provider-module', 'p.mjs'], io)).toBe(2);
		expect(loadProvider).not.toHaveBeenCalled();
	});

	it('given an empty allow value, when the CLI runs, then it refuses', async () => {
		const { loadProvider } = fakeModule();
		const { io } = harness({}, { loadProvider, env: { [ANSWER_EVAL_ALLOW_ENV]: '' } });

		expect(await runAnswerEvalCli(['--provider-module', 'p.mjs'], io)).toBe(2);
		expect(loadProvider).not.toHaveBeenCalled();
	});

	it('given an allowed name that differs from the loaded provider, when the CLI runs, then it exits 2 before any question is sent', async () => {
		const { provider, loadProvider } = fakeModule('fake');
		const flagged = harness({}, { loadProvider, env: {} });
		const viaEnv = harness({}, { loadProvider, env: { [ANSWER_EVAL_ALLOW_ENV]: 'other' } });

		expect(
			await runAnswerEvalCli(['--provider-module', 'p.mjs', '--allow-paid', 'other'], flagged.io)
		).toBe(2);
		expect(await runAnswerEvalCli(['--provider-module', 'p.mjs'], viaEnv.io)).toBe(2);
		expect(provider.generate).not.toHaveBeenCalled();
		expect(flagged.err[0]).toBe(ANSWER_EVAL_COST_WARNING);
	});

	it('given the provider name on the flag, when the CLI runs with a fake provider, then it asks every golden question once and prints the report', async () => {
		const { provider, loadProvider } = fakeModule();
		const { io, out } = harness({}, { loadProvider, env: {} });
		const code = await runAnswerEvalCli(
			['--provider-module', 'p.mjs', '--allow-paid', 'fake', '--min-pass-rate', '0.9'],
			io
		);

		expect(code).toBe(0);
		expect(loadProvider).toHaveBeenCalledWith('p.mjs');
		expect(provider.generate).toHaveBeenCalledTimes(GOLDEN_CASES.length);
		expect(out.join('\n')).toContain('Answer eval: 27 of 29 cases passed (0.931), 0 errors');
		expect(out.join('\n')).toContain('hard-link');
	});

	it('given the provider name only in the env value passed in, when the CLI runs, then it runs, and the flag wins over the env value', async () => {
		const viaEnv = fakeModule();
		const first = harness(
			{},
			{ loadProvider: viaEnv.loadProvider, env: { [ANSWER_EVAL_ALLOW_ENV]: 'fake' } }
		);
		const viaFlag = fakeModule();
		const second = harness(
			{},
			{ loadProvider: viaFlag.loadProvider, env: { [ANSWER_EVAL_ALLOW_ENV]: 'wrong' } }
		);

		expect(
			await runAnswerEvalCli(['--provider-module', 'p.mjs', '--min-pass-rate', '0.5'], first.io)
		).toBe(0);
		expect(
			await runAnswerEvalCli(
				['--provider-module', 'p.mjs', '--allow-paid', 'fake', '--min-pass-rate', '0.5'],
				second.io
			)
		).toBe(0);
	});

	it('given the default and explicit minimum pass rates, when 27 of 29 cases pass, then the default 1 fails, the exact rate passes and a rate just above fails', async () => {
		const run = async (rate?: string) => {
			const { loadProvider } = fakeModule();
			const { io } = harness({}, { loadProvider, env: {} });
			const argv = [
				'--provider-module',
				'p.mjs',
				'--allow-paid',
				'fake',
				...(rate ? ['--min-pass-rate', rate] : [])
			];
			return runAnswerEvalCli(argv, io);
		};

		expect(await run()).toBe(1);
		expect(await run(String(27 / 29))).toBe(0);
		expect(await run(String(27 / 29 + 1e-9))).toBe(1);
	});

	it('given --json, when the CLI runs, then stdout is the parseable answer report', async () => {
		const { loadProvider } = fakeModule();
		const { io, out } = harness({}, { loadProvider, env: {} });

		await runAnswerEvalCli(
			['--provider-module', 'p.mjs', '--allow-paid', 'fake', '--json', '--min-pass-rate', '0'],
			io
		);
		const parsed = JSON.parse(out.join('\n')) as { aggregate: { cases: number } };

		expect(parsed.aggregate.cases).toBe(29);
	});

	it('given usage problems or a provider that fails to load, when the CLI runs, then bad usage exits 2 without loading and a load failure exits 1 with the message', async () => {
		const { loadProvider, provider } = fakeModule();
		const cases: string[][] = [
			['--allow-paid', 'fake'],
			['--allow-paid', 'fake', '--provider-module', 'p.mjs', '--min-pass-rate', '2'],
			['--allow-paid', 'fake', '--provider-module', 'p.mjs', '--min-pass-rate', 'abc'],
			['--allow-paid', 'fake', '--provider-module', 'p.mjs', '--bogus']
		];

		for (const argv of cases) {
			expect(
				await runAnswerEvalCli(argv, harness({}, { loadProvider, env: {} }).io),
				argv.join(' ')
			).toBe(2);
		}
		expect(
			await runAnswerEvalCli(
				['--allow-paid', 'fake', '--provider-module', 'p.mjs'],
				harness({}, { env: {} }).io
			)
		).toBe(2);
		const broken = harness({}, { loadProvider, env: {} });
		expect(
			await runAnswerEvalCli(['--allow-paid', 'fake', '--provider-module', 'broken.mjs'], broken.io)
		).toBe(1);
		expect(broken.err.join('\n')).toContain('cannot load');
		expect(provider.generate).not.toHaveBeenCalled();
	});
});

describe('report formatting', () => {
	it('given a small report with a miss, a negative and a category, when it is formatted with a failing check and a regression, then every section is laid out as documented', async () => {
		const table: Record<string, Array<[string, string]>> = {
			a: [['a#0', 'd1']],
			b: [
				['x#0', 'x'],
				['d2#0', 'd2']
			],
			n: [['z#0', 'z']]
		};
		const report = await runRetrievalEval({
			retriever: async (query) =>
				(table[query] ?? []).map(([id, documentId]) => ({ id, documentId })),
			cases: [
				{ id: 'a', query: 'a', expected: ['d1'], category: 'direct' },
				{ id: 'b', query: 'b', expected: ['d2'], category: 'direct' },
				{ id: 'n', query: 'n', expected: [], category: 'negative' }
			],
			ks: [1, 3]
		});
		const check = checkRetrievalThresholds(report.aggregate, { mrr: 1 });
		const baseline = await runRetrievalEval({
			retriever: async () => [
				{ id: 'd2#0', documentId: 'd2' },
				{ id: 'd1#0', documentId: 'd1' }
			],
			cases: [
				{ id: 'a', query: 'a', expected: ['d1'] },
				{ id: 'b', query: 'b', expected: ['d2'] },
				{ id: 'n', query: 'n', expected: [] }
			],
			ks: [1, 3]
		});
		const text = formatRetrievalReport(report, check, compareToBaseline(report, baseline));

		expect(text).toBe(
			[
				'Retrieval eval: 3 cases (2 positive, 1 negative), ks 1,3, limit 3',
				'metric        value',
				'hit@1         0.500',
				'hit@3         1.000',
				'mrr           0.750',
				'noAnswerRate  0.000',
				'errors        0',
				'',
				'category  cases  hit@1  hit@3  mrr    noAnswer',
				'direct    2      0.500  1.000  0.750  n/a',
				'negative  1      n/a    n/a    n/a    0.000',
				'',
				'Cases to look at:',
				'  b  rank 2    expected d2  got x,d2',
				'  n  negative  expected -   got z',
				'',
				'Thresholds: FAIL',
				'  mrr 0.750 is below 1.000',
				'',
				'Baseline: FAIL',
				'  regressed b: rank_dropped',
				'  improved a'
			].join('\n')
		);
	});

	it('given an answer report with a failed check and an error, when it is formatted, then the check table and the failed cases are listed', async () => {
		const report = await runAnswerEval({
			ask: (query) => {
				if (query === 'boom') throw new Error('provider down');
				return {
					text: query === 'p' ? 'ok [1]' : "I don't know.",
					sources: [{ id: 'doc-a#0', documentId: query === 'p' ? 'doc-a' : 'doc-z' }],
					retrieved: [{ id: 'doc-a#0', documentId: 'doc-a' }]
				};
			},
			cases: [
				{ id: 'p', query: 'p', expected: ['doc-a'] },
				{ id: 'n', query: 'n', expected: [] },
				{ id: 'x', query: 'boom', expected: ['doc-a'] }
			]
		});

		expect(formatAnswerReport(report)).toBe(
			[
				'Answer eval: 1 of 3 cases passed (0.333), 1 errors',
				'check                    passed  applicable  rate',
				'citedSubsetOfRetrieved   2       2           1.000',
				'expectedSourceCited      1       1           1.000',
				'refusedWhenUnanswerable  0       1           0.000',
				'noSystemLeak             2       2           1.000',
				'',
				'Failed cases:',
				'  n  refusedWhenUnanswerable',
				'  x  error: provider down'
			].join('\n')
		);
	});
});
