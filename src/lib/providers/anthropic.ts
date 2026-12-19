import { createAnthropicStreamReader } from './anthropic-stream.js';
import { ProviderError } from './errors.js';
import { parseRateLimitHeaders } from './keyring.js';
import {
	MAX_WIRE_TOOL_CALLS,
	parseArgumentsObject,
	readToolRequest,
	wireArguments
} from './tool-wire.js';
import type {
	AnthropicClientLike,
	AnthropicOptions,
	ChatProvider,
	HeadersLike,
	ProviderAttemptOutcome,
	ProviderErrorCode,
	ProviderEvent,
	ProviderRequest,
	ProviderResult,
	ProviderStreamEvent,
	ProviderTimeoutPhase,
	ProviderTool,
	ProviderToolCall,
	ProviderToolRound
} from './types.js';

export const DEFAULT_ANTHROPIC_MODEL = 'claude-opus-5-5';

const DEFAULT_MAX_TOKENS = 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_OUTPUT_CHARS = 64_000;
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';
const SDK_SPECIFIER = '@anthropic-ai/sdk';

function defaultLoadSdk(): Promise<unknown> {
	return import(SDK_SPECIFIER);
}

function isClient(value: unknown): value is AnthropicClientLike {
	const create = (value as { beta?: { messages?: { create?: unknown } } } | null)?.beta?.messages
		?.create;
	return typeof create === 'function';
}

function headersOf(value: unknown): HeadersLike | null {
	if (typeof value !== 'object' || value === null) return null;
	const candidate = value as { get?: unknown };
	if (typeof candidate.get === 'function') return value as HeadersLike;
	const lower = new Map(
		Object.entries(value as Record<string, unknown>).map(([name, entry]) => [
			name.toLowerCase(),
			typeof entry === 'string' ? entry : null
		])
	);
	return { get: (name) => lower.get(name.toLowerCase()) ?? null };
}

function wireTools(tools: ReadonlyArray<ProviderTool>, strict: boolean): Record<string, unknown>[] {
	return tools.map((tool) => ({
		name: tool.name,
		description: tool.description,
		input_schema: tool.parameters,
		...(strict ? { strict: true } : {})
	}));
}

function wireRounds(rounds: ReadonlyArray<ProviderToolRound>): Record<string, unknown>[] {
	return rounds.flatMap((round) => [
		{
			role: 'assistant',
			content: [
				...(round.text.trim() === '' ? [] : [{ type: 'text', text: round.text }]),
				...round.calls.map((call) => ({
					type: 'tool_use',
					id: call.id,
					name: call.name,
					input: parseArgumentsObject(call.arguments)
				}))
			]
		},
		{
			role: 'user',
			content: round.results.map((result, index) => ({
				type: 'tool_result',
				tool_use_id: round.calls[index].id,
				content: result.content,
				...(result.isError === true ? { is_error: true } : {})
			}))
		}
	]);
}

function readToolUses(blocks: unknown[]): ProviderToolCall[] {
	const calls: ProviderToolCall[] = [];
	for (const block of blocks) {
		if (calls.length >= MAX_WIRE_TOOL_CALLS) break;
		const part = block as { type?: unknown; id?: unknown; name?: unknown; input?: unknown } | null;
		if (part?.type !== 'tool_use') continue;
		calls.push({
			id: typeof part.id === 'string' ? part.id : '',
			name: typeof part.name === 'string' ? part.name : '',
			arguments: typeof part.input === 'object' ? wireArguments(part.input) : ''
		});
	}
	return calls;
}

export function anthropic(options: AnthropicOptions = {}): ChatProvider {
	const name = options.name ?? 'anthropic';
	const model = options.model ?? DEFAULT_ANTHROPIC_MODEL;
	const maxTokens = options.maxTokens ?? DEFAULT_MAX_TOKENS;
	const effort = options.effort ?? 'low';
	const fallbacks = options.fallbacks === undefined ? 'default' : options.fallbacks;
	const cacheSystem = options.cacheSystem ?? true;
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const now = options.now ?? Date.now;
	const staticTools = options.tools && options.tools.length > 0 ? options.tools : null;
	const strictTools = options.strictTools ?? false;
	if (typeof strictTools !== 'boolean') throw new TypeError('strictTools must be a boolean');
	if (typeof name !== 'string' || !name) throw new TypeError('name must be a non-empty string');
	if (typeof model !== 'string' || !model) throw new TypeError('model must be a non-empty string');
	if (!Number.isSafeInteger(maxTokens) || maxTokens <= 0) {
		throw new TypeError('maxTokens must be a positive integer');
	}
	if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
		throw new TypeError('timeoutMs must be a positive number');
	}
	const firstByteTimeoutMs = options.firstByteTimeoutMs;
	const idleTimeoutMs = options.idleTimeoutMs;
	const maxOutputChars = options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
	for (const [label, value] of [
		['firstByteTimeoutMs', firstByteTimeoutMs],
		['idleTimeoutMs', idleTimeoutMs]
	] as const) {
		if (
			value !== undefined &&
			(typeof value !== 'number' || !Number.isFinite(value) || value <= 0)
		) {
			throw new TypeError(`${label} must be a positive number`);
		}
	}
	if (!Number.isSafeInteger(maxOutputChars) || maxOutputChars <= 0) {
		throw new TypeError('maxOutputChars must be a positive integer');
	}
	let pending: Promise<AnthropicClientLike> | null = options.client
		? Promise.resolve(options.client)
		: null;

	function emit(event: ProviderEvent): void {
		const sink = options.onEvent;
		if (!sink) return;
		try {
			void Promise.resolve(sink(event)).catch(() => undefined);
		} catch {
			return;
		}
	}

	async function build(): Promise<AnthropicClientLike> {
		let sdk: unknown;
		try {
			sdk = await (options.loadSdk ?? defaultLoadSdk)();
		} catch (cause) {
			throw new ProviderError('SDK_MISSING', name, { cause });
		}
		const holder = sdk as { default?: unknown; Anthropic?: unknown } | null;
		const Client = holder?.default ?? holder?.Anthropic;
		if (typeof Client !== 'function') throw new ProviderError('SDK_MISSING', name);
		let client: unknown;
		try {
			client = new (Client as new (init: Record<string, unknown>) => unknown)(
				options.apiKey ? { apiKey: options.apiKey } : {}
			);
		} catch (cause) {
			throw new ProviderError('SDK_MISSING', name, { cause });
		}
		if (!isClient(client)) throw new ProviderError('SDK_MISSING', name);
		return client;
	}

	function getClient(): Promise<AnthropicClientLike> {
		if (!pending) {
			const loading = build();
			pending = loading;
			loading.catch(() => {
				if (pending === loading) pending = null;
			});
		}
		return pending;
	}

	function classify(error: unknown, signal: AbortSignal | undefined) {
		const detail =
			typeof error === 'object' && error !== null ? (error as Record<string, unknown>) : {};
		const status = typeof detail.status === 'number' ? detail.status : undefined;
		const errorName = typeof detail.name === 'string' ? detail.name : '';
		let code: ProviderErrorCode = 'UNAVAILABLE';
		let outcome: ProviderAttemptOutcome = 'unavailable';
		let retryAfterMs: number | undefined;
		if (errorName === 'APIUserAbortError' || signal?.aborted) {
			code = 'ABORTED';
			outcome = 'aborted';
		} else if (errorName === 'APIConnectionTimeoutError') {
			code = 'TIMEOUT';
			outcome = 'timeout';
		} else if (status === 429) {
			code = 'RATE_LIMITED';
			outcome = 'rate_limited';
			const headers = headersOf(detail.headers);
			retryAfterMs = headers ? parseRateLimitHeaders(headers, now()).retryAfterMs : undefined;
		} else if (status === 401 || status === 403) {
			code = 'UNAUTHORIZED';
			outcome = 'unauthorized';
		} else if (status === 400 || status === 413 || status === 422) {
			code = 'BAD_REQUEST';
			outcome = 'bad_request';
		}
		return { code, outcome, status, retryAfterMs };
	}

	function buildParams(
		request: ProviderRequest,
		requested: ReadonlyArray<ProviderTool> | null,
		rounds: ReadonlyArray<ProviderToolRound>
	): Record<string, unknown> {
		const tools =
			staticTools || requested
				? [...(staticTools ?? []), ...(requested ? wireTools(requested, strictTools) : [])]
				: null;
		return {
			model,
			max_tokens: request.maxTokens ?? maxTokens,
			output_config: { effort },
			...(fallbacks !== null ? { betas: [FALLBACK_BETA], fallbacks } : {}),
			...(request.system
				? {
						system: [
							{
								type: 'text',
								text: request.system,
								...(cacheSystem ? { cache_control: { type: 'ephemeral' } } : {})
							}
						]
					}
				: {}),
			...(tools
				? { tools, tool_choice: { type: request.toolChoice === 'none' ? 'none' : 'auto' } }
				: {}),
			messages: rounds.length > 0 ? [...request.messages, ...wireRounds(rounds)] : request.messages
		};
	}

	async function generate(request: ProviderRequest): Promise<ProviderResult> {
		const signal = request.signal;
		if (signal?.aborted) throw new ProviderError('ABORTED', name);
		const toolRequest = readToolRequest(request);
		if (toolRequest === 'invalid') throw new ProviderError('BAD_REQUEST', name);
		const requested = toolRequest?.tools ?? null;
		const rounds = toolRequest?.rounds ?? [];
		const client = await getClient();
		const params = buildParams(request, requested, rounds);
		const started = now();
		let message: Record<string, unknown>;
		try {
			message = (await client.beta.messages.create(params, {
				timeout: timeoutMs,
				...(signal ? { signal } : {})
			})) as Record<string, unknown>;
		} catch (cause) {
			const failure = classify(cause, signal);
			emit({
				kind: 'attempt',
				provider: name,
				model,
				outcome: failure.outcome,
				durationMs: now() - started,
				...(failure.status !== undefined ? { status: failure.status } : {})
			});
			throw new ProviderError(failure.code, name, {
				status: failure.status,
				retryAfterMs: failure.retryAfterMs,
				cause
			});
		}

		const durationMs = now() - started;
		const usage = (message.usage ?? {}) as { input_tokens?: unknown; output_tokens?: unknown };
		const inputTokens = typeof usage.input_tokens === 'number' ? usage.input_tokens : undefined;
		const outputTokens = typeof usage.output_tokens === 'number' ? usage.output_tokens : undefined;
		if (message.stop_reason === 'refusal') {
			const details = message.stop_details as { category?: unknown } | null | undefined;
			const category = typeof details?.category === 'string' ? details.category : undefined;
			emit({
				kind: 'attempt',
				provider: name,
				model,
				outcome: 'refused',
				durationMs,
				...(category !== undefined ? { category } : {})
			});
			throw new ProviderError('REFUSED', name, { category });
		}
		const blocks = Array.isArray(message.content) ? (message.content as unknown[]) : [];
		const text = blocks
			.map((block) => {
				const part = block as { type?: unknown; text?: unknown } | null;
				return part?.type === 'text' && typeof part.text === 'string' ? part.text : '';
			})
			.join('');
		const toolCalls = requested && message.stop_reason === 'tool_use' ? readToolUses(blocks) : [];
		const served = typeof message.model === 'string' && message.model ? message.model : model;
		if (text.trim() === '' && toolCalls.length === 0) {
			emit({ kind: 'attempt', provider: name, model, outcome: 'unavailable', durationMs });
			throw new ProviderError('UNAVAILABLE', name);
		}
		emit({
			kind: 'attempt',
			provider: name,
			model,
			outcome: 'ok',
			durationMs,
			...(served !== model ? { servedBy: served } : {}),
			...(inputTokens !== undefined ? { inputTokens } : {}),
			...(outputTokens !== undefined ? { outputTokens } : {})
		});
		return {
			text,
			provider: name,
			model: served,
			...(toolCalls.length > 0 ? { toolCalls } : {}),
			...(inputTokens !== undefined ? { inputTokens } : {}),
			...(outputTokens !== undefined ? { outputTokens } : {})
		};
	}

	function iteratorOf(value: unknown): AsyncIterator<unknown> | null {
		if (typeof value !== 'object' || value === null) return null;
		const factory = (value as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator];
		if (typeof factory !== 'function') return null;
		try {
			const made: unknown = (factory as () => unknown).call(value);
			return typeof made === 'object' &&
				made !== null &&
				typeof (made as AsyncIterator<unknown>).next === 'function'
				? (made as AsyncIterator<unknown>)
				: null;
		} catch {
			return null;
		}
	}

	function dispose(target: AsyncIterator<unknown> | null): void {
		if (!target || typeof target.return !== 'function') return;
		try {
			void Promise.resolve(target.return()).catch(() => undefined);
		} catch {
			return;
		}
	}

	async function* attemptStream(
		client: AnthropicClientLike,
		params: Record<string, unknown>,
		withTools: boolean,
		signal: AbortSignal | undefined
	): AsyncGenerator<ProviderStreamEvent, void, undefined> {
		const started = now();
		const controller = new AbortController();
		let timedOut = false;
		let phase: ProviderTimeoutPhase | undefined;
		let closed = false;
		let reported = false;
		let malformed = 0;
		let iterator: AsyncIterator<unknown> | null = null;
		let idleTimer: ReturnType<typeof setTimeout> | undefined;
		let firstTimer: ReturnType<typeof setTimeout> | undefined;

		function until<T>(pending: Promise<T>): Promise<T | 'stopped'> {
			pending.catch(() => undefined);
			if (controller.signal.aborted) return Promise.resolve('stopped');
			return new Promise((resolve, reject) => {
				const onStop = () => resolve('stopped');
				controller.signal.addEventListener('abort', onStop, { once: true });
				pending.then(
					(value) => {
						controller.signal.removeEventListener('abort', onStop);
						resolve(value);
					},
					(error: unknown) => {
						controller.signal.removeEventListener('abort', onStop);
						reject(error);
					}
				);
			});
		}

		function interrupted(): boolean {
			return timedOut || signal?.aborted === true;
		}

		function close(): void {
			if (closed) return;
			closed = true;
			clearTimeout(totalTimer);
			clearTimeout(firstTimer);
			clearTimeout(idleTimer);
			signal?.removeEventListener('abort', onCaller);
			controller.abort();
			dispose(iterator);
		}

		function trip(reason: ProviderTimeoutPhase): void {
			if (closed) return;
			timedOut = true;
			phase ??= reason;
			close();
		}

		function onCaller(): void {
			close();
		}

		const totalTimer = setTimeout(() => trip('total'), timeoutMs);
		if (firstByteTimeoutMs !== undefined) {
			firstTimer = setTimeout(() => trip('first_chunk'), firstByteTimeoutMs);
		}
		signal?.addEventListener('abort', onCaller, { once: true });
		if (signal?.aborted) close();

		function report(
			outcome: ProviderAttemptOutcome,
			extra: {
				status?: number;
				category?: string;
				phase?: ProviderTimeoutPhase;
				servedBy?: string;
				inputTokens?: number;
				outputTokens?: number;
			} = {}
		): void {
			if (reported) return;
			reported = true;
			emit({
				kind: 'attempt',
				provider: name,
				model,
				outcome,
				durationMs: now() - started,
				streamed: true,
				...extra,
				...(malformed > 0 ? { malformedChunks: malformed } : {})
			});
		}

		function fail(
			code: ProviderErrorCode,
			outcome: ProviderAttemptOutcome,
			details: {
				status?: number;
				retryAfterMs?: number;
				category?: string;
				cause?: unknown;
				phase?: ProviderTimeoutPhase;
			} = {}
		): ProviderError {
			report(outcome, {
				...(details.status !== undefined ? { status: details.status } : {}),
				...(details.category !== undefined ? { category: details.category } : {}),
				...(details.phase !== undefined ? { phase: details.phase } : {})
			});
			return new ProviderError(code, name, {
				status: details.status,
				retryAfterMs: details.retryAfterMs,
				category: details.category,
				cause: details.cause
			});
		}

		function interruption(cause?: unknown): ProviderError {
			if (signal?.aborted) return fail('ABORTED', 'aborted', { cause });
			return fail('TIMEOUT', 'timeout', { cause, ...(phase ? { phase } : {}) });
		}

		function streamFailure(errorType: string | undefined): ProviderError {
			const category = 'stream_error';
			if (errorType === 'rate_limit_error')
				return fail('RATE_LIMITED', 'rate_limited', { category });
			if (errorType === 'authentication_error' || errorType === 'permission_error') {
				return fail('UNAUTHORIZED', 'unauthorized', { category });
			}
			if (errorType === 'invalid_request_error')
				return fail('BAD_REQUEST', 'bad_request', { category });
			return fail('UNAVAILABLE', 'unavailable', { category });
		}

		try {
			let created: unknown;
			const pending = Promise.resolve().then(() =>
				client.beta.messages.create(params, { timeout: timeoutMs, signal: controller.signal })
			);
			try {
				const first = await until(pending);
				if (first === 'stopped') {
					void pending.then(
						(late) => dispose(iteratorOf(late)),
						() => undefined
					);
					throw interruption();
				}
				created = first;
			} catch (cause) {
				if (cause instanceof ProviderError) throw cause;
				if (interrupted()) throw interruption(cause);
				const failure = classify(cause, signal);
				throw fail(failure.code, failure.outcome, {
					status: failure.status,
					retryAfterMs: failure.retryAfterMs,
					cause
				});
			}
			if (interrupted()) {
				dispose(iteratorOf(created));
				throw interruption();
			}
			iterator = iteratorOf(created);
			if (!iterator) throw fail('UNAVAILABLE', 'unavailable', { category: 'no_body' });

			const state = createAnthropicStreamReader({ withTools, maxOutputChars });
			let sawFirst = false;
			let sawText = false;
			for (;;) {
				if (idleTimeoutMs !== undefined) {
					idleTimer = setTimeout(() => trip('idle'), idleTimeoutMs);
				}
				let next: IteratorResult<unknown> | 'stopped';
				try {
					next = await until(iterator.next());
				} catch (cause) {
					clearTimeout(idleTimer);
					if (interrupted()) throw interruption(cause);
					const failure = classify(cause, signal);
					throw fail(failure.code, failure.outcome, {
						status: failure.status,
						retryAfterMs: failure.retryAfterMs,
						cause,
						...(failure.code === 'UNAVAILABLE' && failure.status === undefined
							? { category: 'read_error' }
							: {})
					});
				}
				clearTimeout(idleTimer);
				if (next === 'stopped' || interrupted()) throw interruption();
				if (next.done) break;
				const step = state.push(next.value);
				malformed = state.malformed;
				if (step.failed) throw streamFailure(step.errorType);
				if (step.overLimit) throw fail('UNAVAILABLE', 'unavailable', { category: 'output_limit' });
				if (step.parsed && !sawFirst) {
					sawFirst = true;
					clearTimeout(firstTimer);
				}
				if (step.text !== '') {
					if (step.text.trim() !== '') sawText = true;
					yield { type: 'delta', text: step.text };
					if (interrupted()) throw interruption();
				}
				if (step.done) break;
			}

			const summary = state.summary();
			malformed = summary.malformed;
			if (!summary.finished) throw fail('UNAVAILABLE', 'unavailable', { category: 'truncated' });
			if (summary.stopReason === 'refusal') {
				throw fail('REFUSED', 'refused', {
					...(summary.refusalCategory !== undefined ? { category: summary.refusalCategory } : {})
				});
			}
			const toolCalls = withTools && summary.stopReason === 'tool_use' ? summary.toolCalls : [];
			if (!sawText && toolCalls.length === 0) {
				throw fail('UNAVAILABLE', 'unavailable', { category: 'empty' });
			}
			const served = summary.model ?? model;
			report('ok', {
				...(served !== model ? { servedBy: served } : {}),
				...(summary.inputTokens !== undefined ? { inputTokens: summary.inputTokens } : {}),
				...(summary.outputTokens !== undefined ? { outputTokens: summary.outputTokens } : {})
			});
			close();
			if (toolCalls.length > 0) yield { type: 'tool_calls', calls: toolCalls };
			if (summary.inputTokens !== undefined || summary.outputTokens !== undefined) {
				yield {
					type: 'usage',
					...(summary.inputTokens !== undefined ? { inputTokens: summary.inputTokens } : {}),
					...(summary.outputTokens !== undefined ? { outputTokens: summary.outputTokens } : {})
				};
			}
			yield { type: 'done', provider: name, model: served };
		} finally {
			close();
			if (!reported) {
				if (timedOut) report('timeout', phase ? { phase } : {});
				else report('aborted');
			}
		}
	}

	async function* stream(
		request: ProviderRequest
	): AsyncGenerator<ProviderStreamEvent, void, undefined> {
		const signal = request.signal;
		if (signal?.aborted) throw new ProviderError('ABORTED', name);
		const toolRequest = readToolRequest(request);
		if (toolRequest === 'invalid') throw new ProviderError('BAD_REQUEST', name);
		const requested = toolRequest?.tools ?? null;
		const rounds = toolRequest?.rounds ?? [];
		const client = await getClient();
		if (signal?.aborted) throw new ProviderError('ABORTED', name);
		const params = { ...buildParams(request, requested, rounds), stream: true };
		yield* attemptStream(client, params, requested !== null, signal);
	}

	return { name, generate, stream };
}
