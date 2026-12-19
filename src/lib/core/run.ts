import { detectPromptInjection, sanitizeMessage } from '../server/security.js';
import { checkInjectionForms, validateClientHistory } from './client-history.js';
import { issueChatSession, readChatSession } from './session-token.js';
import {
	CHAT_HISTORY_MAX_TURNS,
	DEFAULT_MAX_ASSISTANT_CHARS,
	createSignedHistory
} from './signed-history.js';
import type {
	AccessDecision,
	AccessDenialReason,
	BudgetConsumeResult,
	ChatContext,
	ChatEvent,
	ChatEventKind,
	ChatPipelineConfig,
	ChatPipelineFailure,
	ChatPipelineRequest,
	ChatPipelineResult,
	ChatPipelineStage,
	ChatPipelineSuccess,
	ChatSource,
	ChatTurn,
	ChatUsage,
	FlagCooldown,
	FlagInfo,
	GenerateInput,
	GenerateResult,
	LimiterPhase,
	LimiterResult,
	ModerationResult,
	RetrievedDocument,
	SignedHistory,
	SignedTurn
} from './types.js';

const DEFAULT_MAX_TURN_CHARS = 1000;
const ACCESS_REASONS: readonly AccessDenialReason[] = [
	'unconfirmed',
	'banned',
	'cooldown',
	'warmup',
	'guest',
	'forbidden',
	'custom'
];

export class StageError extends Error {
	constructor(
		readonly stage: ChatPipelineStage,
		readonly hookCause: unknown
	) {
		super(`chat pipeline stage ${stage} failed`);
	}
}

class MalformedHookResult extends Error {}

type Failure = Omit<ChatPipelineFailure, 'ok'>;

export function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isOptionalNumber(value: unknown): value is number | undefined {
	return value === undefined || (typeof value === 'number' && Number.isFinite(value));
}

export function codePointLength(text: string): number {
	return Array.from(text).length;
}

export function capCodePoints(text: string, cap: number): string {
	if (text.length <= cap) return text;
	return Array.from(text).slice(0, cap).join('');
}

export function readSignal(value: unknown): AbortSignal | undefined {
	if (typeof value !== 'object' || value === null) return undefined;
	const candidate = value as {
		aborted?: unknown;
		addEventListener?: unknown;
		removeEventListener?: unknown;
	};
	return typeof candidate.aborted === 'boolean' &&
		typeof candidate.addEventListener === 'function' &&
		typeof candidate.removeEventListener === 'function'
		? (value as AbortSignal)
		: undefined;
}

export function abortReason(signal: AbortSignal): unknown {
	const reason: unknown = signal.reason;
	return reason ?? new DOMException('The operation was aborted.', 'AbortError');
}

export function raceAbort<T>(work: T | Promise<T>, signal: AbortSignal): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(abortReason(signal));
		if (signal.aborted) onAbort();
		else signal.addEventListener('abort', onAbort, { once: true });
		Promise.resolve(work).then(
			(value) => {
				signal.removeEventListener('abort', onAbort);
				resolve(value);
			},
			(error: unknown) => {
				signal.removeEventListener('abort', onAbort);
				reject(error);
			}
		);
	});
}

export function malformed(hook: string): never {
	const failure = new MalformedHookResult(`${hook} returned a malformed result`);
	throw failure;
}

function checkAccessDecision(value: unknown): AccessDecision {
	if (!isPlainObject(value)) return malformed('checkAccess');
	if (value.allow === true) return { allow: true };
	if (
		value.allow !== false ||
		!ACCESS_REASONS.includes(value.reason as AccessDenialReason) ||
		!isOptionalNumber(value.retryAfterMs) ||
		(value.detail !== undefined && typeof value.detail !== 'string')
	) {
		return malformed('checkAccess');
	}
	return {
		allow: false,
		reason: value.reason as AccessDenialReason,
		...(value.retryAfterMs !== undefined ? { retryAfterMs: value.retryAfterMs } : {}),
		...(typeof value.detail === 'string' ? { detail: value.detail } : {})
	};
}

function checkLimiterResult(value: unknown): LimiterResult {
	if (
		!isPlainObject(value) ||
		typeof value.allowed !== 'boolean' ||
		!isOptionalNumber(value.remaining) ||
		!isOptionalNumber(value.resetAt)
	) {
		return malformed('limiter');
	}
	return value as unknown as LimiterResult;
}

function checkModeration(value: unknown): ModerationResult {
	if (
		!isPlainObject(value) ||
		typeof value.flagged !== 'boolean' ||
		(value.category !== undefined && typeof value.category !== 'string')
	) {
		return malformed('moderate');
	}
	return value as unknown as ModerationResult;
}

function checkDocuments(value: unknown): RetrievedDocument[] {
	if (
		!Array.isArray(value) ||
		!value.every(
			(doc) => isPlainObject(doc) && typeof doc.id === 'string' && typeof doc.content === 'string'
		)
	) {
		return malformed('retrieve');
	}
	return value as RetrievedDocument[];
}

export function checkGenerated(value: unknown): GenerateResult {
	if (
		!isPlainObject(value) ||
		typeof value.text !== 'string' ||
		!isOptionalNumber(value.inputTokens) ||
		!isOptionalNumber(value.outputTokens)
	) {
		return malformed('generate');
	}
	return value as unknown as GenerateResult;
}

export function modelRequests(value: unknown): number {
	return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= 100
		? value
		: 1;
}

function checkSources(value: unknown): ChatSource[] {
	if (
		!Array.isArray(value) ||
		!value.every(
			(source) =>
				isPlainObject(source) &&
				typeof source.id === 'string' &&
				typeof source.title === 'string' &&
				typeof source.marker === 'number' &&
				Number.isSafeInteger(source.marker) &&
				source.marker >= 1 &&
				(source.url === undefined || typeof source.url === 'string') &&
				isOptionalNumber(source.score)
		)
	) {
		return malformed('resolveSources');
	}
	return (value as ChatSource[]).map((source) => ({
		marker: source.marker,
		id: source.id,
		title: source.title,
		...(source.url !== undefined ? { url: source.url } : {}),
		...(source.score !== undefined ? { score: source.score } : {})
	}));
}

function checkBudgetResult(value: unknown): BudgetConsumeResult {
	if (
		!isPlainObject(value) ||
		typeof value.usedBefore !== 'number' ||
		typeof value.usedAfter !== 'number' ||
		typeof value.limit !== 'number' ||
		![value.usedBefore, value.usedAfter, value.limit].every(Number.isFinite)
	) {
		return malformed('budget.consume');
	}
	return value as unknown as BudgetConsumeResult;
}

function checkFlagResponse(value: unknown): FlagCooldown | undefined {
	if (value === undefined || value === null) return undefined;
	if (!isPlainObject(value) || value.cooldown !== true || !isOptionalNumber(value.retryAfterMs)) {
		return malformed('onFlagged');
	}
	return value as unknown as FlagCooldown;
}

export interface RunSettings {
	config: ChatPipelineConfig;
	maxMessageChars: number;
	maxTurns: number;
	maxTurnChars: number;
	now(): number;
	sessionCap: number | undefined;
}

export function createRunSettings(
	config: ChatPipelineConfig,
	maxMessageChars: number
): RunSettings {
	return {
		config,
		maxMessageChars,
		maxTurns: config.history?.maxTurns ?? CHAT_HISTORY_MAX_TURNS,
		maxTurnChars: config.history?.maxTurnChars ?? DEFAULT_MAX_TURN_CHARS,
		now: config.now ?? Date.now,
		sessionCap: config.session
			? (config.session.maxAssistantChars ?? DEFAULT_MAX_ASSISTANT_CHARS)
			: undefined
	};
}

export interface PreparedRequest {
	ok: true;
	userMessage: string;
	history: ChatTurn[];
	documents: RetrievedDocument[];
	messages: ChatTurn[];
	signer: SignedHistory | null;
	nextSeq: number;
	lastSig: string;
}

export interface Run {
	gates(): Promise<PreparedRequest | ChatPipelineFailure>;
	stage<T>(name: ChatPipelineStage, run: () => T | Promise<T>): Promise<T>;
	generateInput(prepared: PreparedRequest): GenerateInput;
	filterPartial(prepared: PreparedRequest, text: string): Promise<string>;
	finish(prepared: PreparedRequest, generated: GenerateResult): Promise<ChatPipelineSuccess>;
	fail(error: unknown): Promise<ChatPipelineFailure>;
	sessionToken(): string | undefined;
	remaining(): number | undefined;
}

export function createRun(
	settings: RunSettings,
	request: ChatPipelineRequest,
	ctx: ChatContext,
	signalOverride?: AbortSignal
): Run {
	const { config, maxMessageChars, maxTurns, maxTurnChars, now } = settings;
	const detect = config.detectInjection ?? detectPromptInjection;
	const limiters = config.limiters ?? [];
	const session = config.session;
	const started = now();
	const timings: Partial<Record<ChatPipelineStage, number>> = {};
	const counts = {
		messageChars: 0,
		historyTurns: 0,
		droppedTurns: 0,
		documents: 0,
		replyChars: 0
	};
	let sessionId: string | null = null;
	let sessionToken: string | undefined;
	let remaining: number | undefined;
	let userMessage = '';
	const signal = signalOverride ?? readSignal(request.signal);

	function signerFor(id: string): SignedHistory | null {
		if (!session) return null;
		return createSignedHistory({ sessionId: id }, session.secret, {
			maxTurns,
			purpose: session.purpose,
			maxUserChars: maxMessageChars,
			maxAssistantChars: session.maxAssistantChars
		});
	}

	async function emit(event: ChatEvent): Promise<void> {
		if (!config.onEvent) return;
		try {
			await config.onEvent(event);
		} catch {
			return;
		}
	}

	function event(kind: ChatEventKind, extra: Partial<ChatEvent> = {}): ChatEvent {
		return {
			kind,
			...extra,
			counts: { ...counts },
			durationMs: now() - started,
			timings: { ...timings },
			userId: ctx.userId,
			sessionId
		};
	}

	async function stage<T>(name: ChatPipelineStage, run: () => T | Promise<T>): Promise<T> {
		const begin = now();
		const interruptible = name !== 'finalize';
		try {
			if (signal?.aborted) throw abortReason(signal);
			return signal && interruptible ? await raceAbort(run(), signal) : await run();
		} catch (cause) {
			throw new StageError(name, signal?.aborted ? abortReason(signal) : cause);
		} finally {
			timings[name] = (timings[name] ?? 0) + (now() - begin);
		}
	}

	async function reject(failure: Failure): Promise<ChatPipelineFailure> {
		const result: ChatPipelineFailure = {
			ok: false,
			...failure,
			...(failure.remaining === undefined && remaining !== undefined ? { remaining } : {}),
			...(sessionToken ? { sessionToken } : {})
		};
		const kind: ChatEventKind = failure.code === 'CHAT_UNAVAILABLE' ? 'unavailable' : 'rejected';
		await emit(
			event(kind, {
				code: failure.code,
				stage: failure.stage,
				...(failure.reason ? { reason: failure.reason } : {}),
				...(failure.limiter ? { limiter: failure.limiter } : {}),
				...(config.includeContent && userMessage ? { content: { message: userMessage } } : {})
			})
		);
		return result;
	}

	async function flagged(flag: FlagInfo, at: ChatPipelineStage): Promise<ChatPipelineFailure> {
		await emit(
			event('flagged', {
				stage: at,
				source: flag.source,
				...(flag.rule ? { rule: flag.rule } : {}),
				...(flag.category ? { category: flag.category } : {})
			})
		);
		const onFlagged = config.onFlagged;
		const cooldown = onFlagged
			? await stage(at, async () => checkFlagResponse(await onFlagged(flag, ctx)))
			: undefined;
		return reject({
			code: 'FLAGGED',
			stage: at,
			flag,
			...(cooldown ? { reason: 'cooldown' as const } : {}),
			...(cooldown?.retryAfterMs !== undefined ? { retryAfterMs: cooldown.retryAfterMs } : {})
		});
	}

	let limitKey: string | undefined;
	async function runLimiters(phase: LimiterPhase): Promise<ChatPipelineFailure | null> {
		for (const limiter of limiters) {
			if ((limiter.phase ?? 'afterHumanCheck') !== phase) continue;
			if (limitKey === undefined) {
				limitKey = await stage('limit', () => {
					const key = config.limitKey
						? config.limitKey(ctx)
						: (ctx.userId ?? ctx.clientId ?? 'anonymous');
					return typeof key === 'string' ? key : malformed('limitKey');
				});
			}
			const key = limitKey;
			const result = await stage('limit', async () =>
				checkLimiterResult(await limiter.consume(key, ctx))
			);
			if (!result.allowed) {
				return reject({
					code: 'RATE_LIMITED',
					stage: 'limit',
					limiter: limiter.name,
					remaining: 0,
					...(result.resetAt !== undefined
						? { retryAfterMs: Math.max(0, result.resetAt - now()) }
						: {})
				});
			}
			if (result.remaining !== undefined) {
				remaining =
					remaining === undefined ? result.remaining : Math.min(remaining, result.remaining);
			}
		}
		return null;
	}

	async function gates(): Promise<PreparedRequest | ChatPipelineFailure> {
		if (signal?.aborted) throw new StageError('parse', abortReason(signal));
		const body = request.body;
		if (!isPlainObject(body)) return reject({ code: 'INVALID_BODY', stage: 'parse' });
		const message = body.message;
		if (typeof message !== 'string') return reject({ code: 'INVALID_MESSAGE', stage: 'parse' });
		if (message.length > maxMessageChars * 2 || codePointLength(message) > maxMessageChars) {
			return reject({ code: 'MESSAGE_TOO_LONG', stage: 'parse' });
		}
		userMessage = sanitizeMessage(message, message.length);
		counts.messageChars = codePointLength(userMessage);
		if (!userMessage) return reject({ code: 'EMPTY_MESSAGE', stage: 'parse' });

		let history: ChatTurn[] = [];
		let signer: SignedHistory | null = null;
		let nextSeq = 0;
		let lastSig = '';
		if (session) {
			if (body.history !== undefined && !Array.isArray(body.history)) {
				return reject({ code: 'INVALID_HISTORY', stage: 'history' });
			}
			const rawCount = Array.isArray(body.history) ? body.history.length : 0;
			const presented = await stage('history', () =>
				readChatSession(body.sessionToken, ctx.userId, session.secret, now())
			);
			if (presented) {
				sessionId = presented.sessionId;
				sessionToken = body.sessionToken as string;
				signer = signerFor(presented.sessionId);
				const active = signer;
				const verified = await stage('history', () =>
					active ? active.verify(body.history) : { turns: [], nextSeq: 0, lastSig: '' }
				);
				history = verified.turns;
				nextSeq = verified.nextSeq;
				lastSig = verified.lastSig;
			}
			counts.droppedTurns = Math.max(0, Math.min(rawCount, 2 * maxTurns) - history.length);
		} else {
			const checked = await stage('history', () =>
				validateClientHistory(body.history, { maxTurns, maxTurnChars, detectInjection: detect })
			);
			if (!checked.ok) {
				if (checked.code === 'INVALID_HISTORY') {
					return reject({ code: 'INVALID_HISTORY', stage: 'history' });
				}
				return await flagged(
					{ source: 'history', ...(checked.rule ? { rule: checked.rule } : {}) },
					'history'
				);
			}
			history = checked.turns;
			counts.droppedTurns = checked.dropped;
		}
		counts.historyTurns = history.length;

		const checkAccess = config.checkAccess;
		if (checkAccess) {
			const decision = await stage('access', async () =>
				checkAccessDecision(await checkAccess(ctx))
			);
			if (!decision.allow) {
				return reject({
					code: 'ACCESS_DENIED',
					stage: 'access',
					reason: decision.reason,
					...(decision.retryAfterMs !== undefined ? { retryAfterMs: decision.retryAfterMs } : {}),
					...(decision.detail !== undefined ? { detail: decision.detail } : {})
				});
			}
		}

		const early = await runLimiters('beforeHumanCheck');
		if (early) return early;

		if (session && !sessionId) {
			const verifyHuman = config.verifyHuman;
			if (verifyHuman) {
				const proof = body.humanProof;
				if (proof === undefined || proof === null || proof === '') {
					return reject({ code: 'HUMAN_CHECK_REQUIRED', stage: 'human' });
				}
				const passed = await stage('human', () => verifyHuman({ proof, ctx }));
				if (passed !== true) return reject({ code: 'HUMAN_CHECK_FAILED', stage: 'human' });
			}
			const issued = await stage('human', async () => {
				const token = await issueChatSession(ctx.userId, session.secret, now(), session.ttlMs);
				const read = await readChatSession(token, ctx.userId, session.secret, now());
				if (!read) throw new Error('issued chat session did not verify');
				return { token, read };
			});
			sessionToken = issued.token;
			sessionId = issued.read.sessionId;
			signer = signerFor(sessionId);
		}

		const late = await runLimiters('afterHumanCheck');
		if (late) return late;

		const budget = config.budget;
		if (budget) {
			const exhausted = await stage('budget', async () => {
				const value = await budget.isExhausted(ctx);
				return typeof value === 'boolean' ? value : malformed('budget.isExhausted');
			});
			if (exhausted) return reject({ code: 'BUDGET_EXHAUSTED', stage: 'budget' });
		}

		const injection = await stage('moderation', () =>
			checkInjectionForms(message, userMessage, detect)
		);
		if (injection.isInjection) {
			return await flagged(
				{ source: 'message', ...(injection.pattern ? { rule: injection.pattern } : {}) },
				'moderation'
			);
		}
		if (injection.isSuspicious) {
			await emit(
				event('suspicious', {
					stage: 'moderation',
					source: 'message',
					...(injection.pattern ? { rule: injection.pattern } : {})
				})
			);
		}
		const moderate = config.moderate;
		if (moderate) {
			const verdict = await stage('moderation', async () =>
				checkModeration(await moderate({ message: userMessage, ctx }))
			);
			if (verdict.flagged) {
				return await flagged(
					{
						source: 'moderation',
						...(verdict.category !== undefined ? { category: verdict.category } : {})
					},
					'moderation'
				);
			}
		}

		const retrieve = config.retrieve;
		const documents = retrieve
			? await stage('retrieve', async () =>
					checkDocuments(
						await retrieve({ query: userMessage, history, ctx, ...(signal ? { signal } : {}) })
					)
				)
			: [];
		counts.documents = documents.length;

		return {
			ok: true,
			userMessage,
			history,
			documents,
			messages: [...history, { role: 'user', content: userMessage }],
			signer,
			nextSeq,
			lastSig
		};
	}

	function generateInput(prepared: PreparedRequest): GenerateInput {
		return {
			messages: prepared.messages,
			userMessage: prepared.userMessage,
			history: prepared.history,
			documents: prepared.documents,
			ctx,
			...(signal ? { signal } : {})
		};
	}

	async function filterPartial(prepared: PreparedRequest, text: string): Promise<string> {
		const filterOutput = config.filterOutput;
		if (!filterOutput) return text;
		const result = await filterOutput({
			text,
			documents: prepared.documents,
			ctx,
			partial: true
		});
		return typeof result === 'string' ? result : malformed('filterOutput');
	}

	async function finish(
		prepared: PreparedRequest,
		generated: GenerateResult
	): Promise<ChatPipelineSuccess> {
		const { documents, signer, nextSeq, lastSig } = prepared;
		const filterOutput = config.filterOutput;
		const filtered = filterOutput
			? await stage('output', async () => {
					const text = await filterOutput({ text: generated.text, documents, ctx });
					return typeof text === 'string' ? text : malformed('filterOutput');
				})
			: generated.text;
		const reply = session
			? capCodePoints(filtered, session.maxAssistantChars ?? DEFAULT_MAX_ASSISTANT_CHARS)
			: filtered;
		counts.replyChars = codePointLength(reply);

		const resolveSources = config.resolveSources;
		const sources = resolveSources
			? await stage('output', async () =>
					checkSources(await resolveSources({ reply, documents, ctx }))
				)
			: undefined;

		const budget = config.budget;
		if (budget) {
			const usage: ChatUsage = {
				requests: modelRequests(generated.requests),
				...(generated.inputTokens !== undefined ? { inputTokens: generated.inputTokens } : {}),
				...(generated.outputTokens !== undefined ? { outputTokens: generated.outputTokens } : {})
			};
			const spent = await stage('finalize', async () =>
				checkBudgetResult(await budget.consume(usage, ctx))
			);
			for (const threshold of [80, 100] as const) {
				const boundary = (spent.limit * threshold) / 100;
				if (spent.usedBefore < boundary && spent.usedAfter >= boundary) {
					await emit(event('budget', { threshold, used: spent.usedAfter, limit: spent.limit }));
				}
			}
		}

		let turns: SignedTurn[] | undefined;
		const activeSigner = signer;
		if (activeSigner) {
			turns = await stage('finalize', async () => {
				const user = await activeSigner.sign(
					{ role: 'user', content: prepared.userMessage },
					nextSeq,
					lastSig
				);
				const assistant = await activeSigner.sign(
					{ role: 'assistant', content: reply },
					nextSeq + 1,
					user.sig
				);
				return [user, assistant];
			});
		}

		if (signal?.aborted) throw new StageError('finalize', abortReason(signal));
		await emit(
			event(
				'completed',
				config.includeContent ? { content: { message: prepared.userMessage, reply } } : {}
			)
		);
		return {
			ok: true,
			reply,
			userMessage: prepared.userMessage,
			documents,
			...(sources ? { sources } : {}),
			...(remaining !== undefined ? { remaining } : {}),
			...(sessionToken ? { sessionToken } : {}),
			...(turns ? { turns } : {})
		};
	}

	async function fail(error: unknown): Promise<ChatPipelineFailure> {
		if (error instanceof StageError) {
			return reject({ code: 'CHAT_UNAVAILABLE', stage: error.stage, cause: error.hookCause });
		}
		return reject({ code: 'CHAT_UNAVAILABLE', stage: 'parse', cause: error });
	}

	return {
		gates,
		stage,
		generateInput,
		filterPartial,
		finish,
		fail,
		sessionToken: () => sessionToken,
		remaining: () => remaining
	};
}

export async function handleRequest(
	settings: RunSettings,
	request: ChatPipelineRequest,
	ctx: ChatContext
): Promise<ChatPipelineResult> {
	const run = createRun(settings, request, ctx);
	try {
		const prepared = await run.gates();
		if (!prepared.ok) return prepared;
		const generated = await run.stage('generate', async () =>
			checkGenerated(await settings.config.generate(run.generateInput(prepared)))
		);
		return await run.finish(prepared, generated);
	} catch (error) {
		return run.fail(error);
	}
}
