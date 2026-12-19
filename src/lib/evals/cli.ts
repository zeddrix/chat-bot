import type { ChatProvider } from '../providers/types.js';
import {
	ANSWER_EVAL_COST_WARNING,
	AnswerEvalOptInError,
	createGroundedAsk,
	runAnswerEval
} from './answers.js';
import { GOLDEN_CASES, createGoldenRetriever } from './golden.js';
import { formatAnswerReport, formatRetrievalReport } from './report.js';
import { checkRetrievalThresholds, compareToBaseline, runRetrievalEval } from './retrieval.js';
import type { RetrievalBaseline, RetrievalThresholds } from './types.js';

export const ANSWER_EVAL_ALLOW_ENV = 'CHAT_BOT_EVAL_ALLOW_PAID';

export interface EvalCliIo {
	out(text: string): void;
	err(text: string): void;
	readText(path: string): Promise<string>;
	env?: Readonly<Record<string, string | undefined>>;
	loadProvider?(path: string): Promise<ChatProvider>;
}

type Flags = Map<string, string | true>;

class UsageError extends Error {}

function parseFlags(
	argv: ReadonlyArray<string>,
	valued: ReadonlyArray<string>,
	bare: ReadonlyArray<string>
): Flags {
	const flags: Flags = new Map();
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index] ?? '';
		if (bare.includes(arg)) {
			flags.set(arg, true);
		} else if (valued.includes(arg)) {
			const value = argv[index + 1];
			if (value === undefined || value.startsWith('--'))
				throw new UsageError(`${arg} needs a value`);
			flags.set(arg, value);
			index += 1;
		} else {
			throw new UsageError(`unknown argument ${arg}`);
		}
	}
	return flags;
}

function text(flags: Flags, name: string): string | undefined {
	const value = flags.get(name);
	return typeof value === 'string' ? value : undefined;
}

async function readJson(io: EvalCliIo, path: string): Promise<unknown> {
	try {
		return JSON.parse(await io.readText(path)) as unknown;
	} catch {
		throw new UsageError(`cannot read ${path} as JSON`);
	}
}

function fail(io: EvalCliIo, error: unknown): number {
	io.err(error instanceof Error ? error.message : 'eval failed');
	return error instanceof UsageError ||
		error instanceof TypeError ||
		error instanceof AnswerEvalOptInError
		? 2
		: 1;
}

export async function runRetrievalEvalCli(
	argv: ReadonlyArray<string>,
	io: EvalCliIo
): Promise<number> {
	try {
		const flags = parseFlags(argv, ['--thresholds', '--baseline'], ['--json']);
		const thresholdsPath = text(flags, '--thresholds');
		const baselinePath = text(flags, '--baseline');
		const thresholds = thresholdsPath
			? ((await readJson(io, thresholdsPath)) as RetrievalThresholds)
			: undefined;
		const baseline = baselinePath
			? ((await readJson(io, baselinePath)) as RetrievalBaseline)
			: undefined;
		const report = await runRetrievalEval({
			retriever: await createGoldenRetriever(),
			cases: GOLDEN_CASES
		});
		const check = thresholds ? checkRetrievalThresholds(report.aggregate, thresholds) : undefined;
		const comparison = baseline ? compareToBaseline(report, baseline) : undefined;
		io.out(
			flags.has('--json')
				? JSON.stringify(report, null, 2)
				: formatRetrievalReport(report, check, comparison)
		);
		return check?.passed === false || comparison?.passed === false ? 1 : 0;
	} catch (error) {
		return fail(io, error);
	}
}

export async function runAnswerEvalCli(
	argv: ReadonlyArray<string>,
	io: EvalCliIo
): Promise<number> {
	try {
		const flags = parseFlags(
			argv,
			['--provider-module', '--allow-paid', '--min-pass-rate'],
			['--json']
		);
		io.err(ANSWER_EVAL_COST_WARNING);
		const allow = text(flags, '--allow-paid') ?? io.env?.[ANSWER_EVAL_ALLOW_ENV];
		if (!allow) {
			throw new AnswerEvalOptInError(
				`refusing to run: pass --allow-paid <provider name> or set ${ANSWER_EVAL_ALLOW_ENV} to the provider name`
			);
		}
		const modulePath = text(flags, '--provider-module');
		if (!modulePath || !io.loadProvider)
			throw new UsageError('--provider-module <path> is required');
		const minPassRate = Number(text(flags, '--min-pass-rate') ?? '1');
		if (!Number.isFinite(minPassRate) || minPassRate < 0 || minPassRate > 1) {
			throw new UsageError('--min-pass-rate must be a number from 0 to 1');
		}
		const provider = await io.loadProvider(modulePath);
		const report = await runAnswerEval({
			ask: createGroundedAsk({
				retriever: await createGoldenRetriever(),
				provider,
				allowPaid: allow
			}),
			cases: GOLDEN_CASES
		});
		io.out(flags.has('--json') ? JSON.stringify(report, null, 2) : formatAnswerReport(report));
		return (report.aggregate.passRate ?? 0) < minPassRate ? 1 : 0;
	} catch (error) {
		return fail(io, error);
	}
}
