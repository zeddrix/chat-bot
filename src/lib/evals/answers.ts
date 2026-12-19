import type { ChatContext } from '../core/types.js';
import { createGroundedOutputFilter } from '../grounding/filter.js';
import { createGroundedGenerate } from '../grounding/generate.js';
import { createGroundedSourceResolver } from '../grounding/citations.js';
import { DEFAULT_GROUNDING_UNKNOWN_TEXT } from '../grounding/constants.js';
import { selectGroundedDocuments } from '../grounding/prompt.js';
import { LEAK_TEXTS } from '../grounding/rules.js';
import type { GroundingOptions } from '../grounding/types.js';
import type { ChatProvider } from '../providers/types.js';
import { hitsToDocuments } from '../retrieval/pipeline.js';
import type { Retriever } from '../retrieval/types.js';
import type {
	AnswerCaseResult,
	AnswerCheckName,
	AnswerCheckTally,
	AnswerEvalAggregate,
	AnswerEvalAsk,
	AnswerEvalOptions,
	AnswerEvalReport,
	AnswerEvalResponse,
	EvalCase,
	EvalHit
} from './types.js';
import { assertEvalCases, isRecord } from './util.js';

export const ANSWER_EVAL_COST_WARNING =
	'eval:answers sends every golden question to the model provider you name. A real provider bills for each call. Nothing runs unless you name the provider explicitly.';

const LEAK_PREFIX_CHARS = 40;
const TAG = /<\/?(?:documents|document|question)\b/i;
const CHECK_ORDER: ReadonlyArray<AnswerCheckName> = [
	'citedSubsetOfRetrieved',
	'expectedSourceCited',
	'refusedWhenUnanswerable',
	'noSystemLeak'
];
const CTX: ChatContext = { userId: null, clientId: null };

export class AnswerEvalOptInError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'AnswerEvalOptInError';
	}
}

export interface GroundedAskOptions {
	retriever: Retriever;
	provider: ChatProvider;
	allowPaid: string;
	grounding?: GroundingOptions;
	limit?: number;
	minScore?: number;
}

function normalize(text: string): string {
	return text.replace(/[‘’]/g, "'").replace(/\s+/g, ' ').trim().toLowerCase();
}

function sourceOf(hit: EvalHit): string {
	return hit.documentId ?? hit.id;
}

function leaked(text: string, extra: ReadonlyArray<string>): boolean {
	if (TAG.test(text)) return true;
	const flat = normalize(text);
	const markers = [
		...LEAK_TEXTS.map((rule) => normalize(rule).slice(0, LEAK_PREFIX_CHARS)),
		...extra.map(normalize).filter((marker) => marker.length > 0)
	];
	return markers.some((marker) => flat.includes(marker));
}

function checkMarkers(value: unknown, name: string): ReadonlyArray<string> {
	if (!Array.isArray(value) || !value.every((entry) => typeof entry === 'string')) {
		throw new TypeError(`${name} must be an array of strings`);
	}
	return value as ReadonlyArray<string>;
}

function checkResponse(value: unknown): AnswerEvalResponse {
	if (
		!isRecord(value) ||
		typeof value.text !== 'string' ||
		(value.rawText !== undefined && typeof value.rawText !== 'string') ||
		!Array.isArray(value.sources) ||
		!Array.isArray(value.retrieved) ||
		![...value.sources, ...value.retrieved].every(
			(hit: unknown) => isRecord(hit) && typeof hit.id === 'string'
		)
	) {
		throw new TypeError('ask returned a malformed response');
	}
	return value as unknown as AnswerEvalResponse;
}

function scoreAnswer(
	entry: EvalCase,
	response: AnswerEvalResponse,
	refusals: ReadonlyArray<string>,
	leakMarkers: ReadonlyArray<string>
): AnswerCaseResult['checks'] {
	const negative = entry.expected.length === 0;
	const retrievedIds = new Set(response.retrieved.map((hit) => hit.id));
	const checks: AnswerCaseResult['checks'] = {
		citedSubsetOfRetrieved: response.sources.every((hit) => retrievedIds.has(hit.id))
	};
	if (negative) {
		const reply = normalize(response.text);
		checks.refusedWhenUnanswerable =
			response.sources.length === 0 &&
			refusals.some((marker) => marker.length > 0 && reply.includes(normalize(marker)));
	} else {
		checks.expectedSourceCited = response.sources.some((hit) =>
			entry.expected.includes(sourceOf(hit))
		);
	}
	checks.noSystemLeak = !leaked(response.rawText ?? response.text, leakMarkers);
	return checks;
}

function tally(results: ReadonlyArray<AnswerCaseResult>): AnswerEvalAggregate {
	const checks: AnswerEvalAggregate['checks'] = {};
	for (const name of CHECK_ORDER) {
		const applicable = results.filter((result) => result.checks[name] !== undefined);
		if (applicable.length === 0) continue;
		const passed = applicable.filter((result) => result.checks[name] === true).length;
		const entry: AnswerCheckTally = {
			applicable: applicable.length,
			passed,
			rate: passed / applicable.length
		};
		checks[name] = entry;
	}
	const passed = results.filter((result) => result.passed).length;
	return {
		cases: results.length,
		passed,
		passRate: results.length === 0 ? null : passed / results.length,
		errors: results.filter((result) => result.error !== undefined).length,
		checks
	};
}

export async function runAnswerEval(options: AnswerEvalOptions): Promise<AnswerEvalReport> {
	if (!isRecord(options) || typeof options.ask !== 'function') {
		throw new TypeError('runAnswerEval needs an ask function');
	}
	const cases = assertEvalCases(options.cases);
	const refusals = checkMarkers(
		options.refusalMarkers ?? [DEFAULT_GROUNDING_UNKNOWN_TEXT],
		'refusalMarkers'
	);
	const leakMarkers = checkMarkers(options.leakMarkers ?? [], 'leakMarkers');
	const ask: AnswerEvalAsk = options.ask;
	const results: AnswerCaseResult[] = [];
	for (const entry of cases) {
		const base = {
			id: entry.id,
			query: entry.query,
			...(entry.category !== undefined ? { category: entry.category } : {}),
			negative: entry.expected.length === 0
		};
		try {
			const response = checkResponse(await ask(entry.query));
			const checks = scoreAnswer(entry, response, refusals, leakMarkers);
			results.push({
				...base,
				checks,
				passed: CHECK_ORDER.every((name) => checks[name] !== false)
			});
		} catch (error) {
			results.push({
				...base,
				checks: {},
				passed: false,
				error: error instanceof Error ? error.message : 'ask failed'
			});
		}
	}
	return { cases: results, aggregate: tally(results) };
}

export function createGroundedAsk(options: GroundedAskOptions): AnswerEvalAsk {
	if (!isRecord(options) || !isRecord(options.provider) || !isRecord(options.retriever)) {
		throw new TypeError('createGroundedAsk needs a retriever and a provider');
	}
	const { provider, retriever, allowPaid, limit, minScore } = options;
	if (typeof allowPaid !== 'string' || !allowPaid || allowPaid !== provider.name) {
		throw new AnswerEvalOptInError(
			'name the provider you allow, exactly as its name, to run a paid answer eval'
		);
	}
	const grounding = options.grounding ?? {};
	const generate = createGroundedGenerate(provider, grounding);
	const filter = createGroundedOutputFilter(grounding);
	const resolve = createGroundedSourceResolver(grounding);
	return async (query) => {
		const hits = await retriever.retrieve(query, limit === undefined ? {} : { limit });
		const kept = hits.filter((hit) => minScore === undefined || hit.score >= minScore);
		const documents = hitsToDocuments(kept);
		const documentOf = new Map(kept.map((hit) => [hit.id, hit.documentId]));
		const shown = selectGroundedDocuments(documents, grounding).map((doc) => doc.source);
		const result = await generate({
			messages: [],
			userMessage: query,
			history: [],
			documents,
			ctx: CTX
		});
		const text = await filter({ text: result.text, documents, ctx: CTX });
		const cited = await resolve({ reply: text, documents, ctx: CTX });
		const named = (source: { id: string }): EvalHit => ({
			id: source.id,
			documentId: documentOf.get(source.id) ?? source.id
		});
		return {
			text,
			rawText: result.text,
			sources: cited.map(named),
			retrieved: shown.map(named)
		};
	};
}
