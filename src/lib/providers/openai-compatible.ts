import { ProviderError } from './errors.js';
import { createKeyring } from './keyring.js';
import { createOpenAIStreamReader } from './openai-stream.js';
import { SseLimitError, createSseParser } from './sse.js';
import type { SseMessage } from './sse.js';
import { MAX_WIRE_TOOL_CALLS, readToolRequest, wireArguments } from './tool-wire.js';
import type {
	ChatProvider,
	KeyHeadroom,
	KeyLease,
	Keyring,
	OpenAICompatibleOptions,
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

export const GROQ_BASE_URL = 'https://api.groq.com/openai/v1';
export const DEFAULT_OPENAI_COMPATIBLE_TEMPERATURE = 0.2;

const DEFAULT_MODEL = 'llama-3.3-70b-versatile';
const DEFAULT_MAX_TOKENS = 500;
const DEFAULT_TIMEOUT_MS = 12_000;
const DEFAULT_MAX_OUTPUT_CHARS = 64_000;
const RESERVED_BODY_KEYS = ['model', 'messages', 'stream', 'temperature', 'max_tokens'];

interface Failure {
	code: ProviderErrorCode;
	status?: number;
	cause?: unknown;
	retryAfterMs?: number;
	category?: string;
}

type StreamAttemptEnd =
	| { kind: 'complete' }
	| { kind: 'next-key'; failure: Failure }
	| { kind: 'next-model'; failure: Failure }
	| { kind: 'fatal'; failure: Failure };

type AttemptResult =
	| { kind: 'ok'; result: ProviderResult }
	| { kind: 'next-key'; failure: Failure }
	| { kind: 'next-model'; failure: Failure }
	| { kind: 'fatal'; failure: Failure };

function positive(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isCount(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value);
}

function readToolCalls(value: unknown): ProviderToolCall[] {
	if (!Array.isArray(value)) return [];
	const calls: ProviderToolCall[] = [];
	for (const entry of value.slice(0, MAX_WIRE_TOOL_CALLS)) {
		if (typeof entry !== 'object' || entry === null) continue;
		const candidate = entry as { id?: unknown; function?: unknown };
		const fn = candidate.function;
		if (typeof fn !== 'object' || fn === null) continue;
		const detail = fn as { name?: unknown; arguments?: unknown };
		calls.push({
			id: typeof candidate.id === 'string' ? candidate.id : '',
			name: typeof detail.name === 'string' ? detail.name : '',
			arguments: wireArguments(detail.arguments)
		});
	}
	return calls;
}

function parseCompletion(
	body: unknown,
	withTools: boolean
): {
	text: string;
	toolCalls: ProviderToolCall[];
	inputTokens?: number;
	outputTokens?: number;
} | null {
	if (typeof body !== 'object' || body === null) return null;
	const choices = (body as { choices?: unknown }).choices;
	if (!Array.isArray(choices) || choices.length === 0) return null;
	const message = (choices[0] as { message?: { content?: unknown; tool_calls?: unknown } } | null)
		?.message;
	const content = message?.content;
	const toolCalls = withTools ? readToolCalls(message?.tool_calls) : [];
	const text = typeof content === 'string' ? content : '';
	if (toolCalls.length === 0 && text.trim() === '') return null;
	const usage = (body as { usage?: { prompt_tokens?: unknown; completion_tokens?: unknown } })
		.usage;
	return {
		text,
		toolCalls,
		...(isCount(usage?.prompt_tokens) ? { inputTokens: usage.prompt_tokens } : {}),
		...(isCount(usage?.completion_tokens) ? { outputTokens: usage.completion_tokens } : {})
	};
}

function wireTools(tools: ReadonlyArray<ProviderTool>, strict: boolean): unknown[] {
	return tools.map((tool) => ({
		type: 'function',
		function: {
			name: tool.name,
			description: tool.description,
			parameters: tool.parameters,
			...(strict ? { strict: true } : {})
		}
	}));
}

function wireRounds(rounds: ReadonlyArray<ProviderToolRound>): unknown[] {
	return rounds.flatMap((round) => [
		{
			role: 'assistant',
			content: round.text === '' ? null : round.text,
			tool_calls: round.calls.map((call) => ({
				id: call.id,
				type: 'function',
				function: { name: call.name, arguments: call.arguments }
			}))
		},
		...round.results.map((result, index) => ({
			role: 'tool',
			tool_call_id: round.calls[index].id,
			content: result.content
		}))
	]);
}

function cloneJson(value: unknown, active: Set<object>): unknown {
	if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
	if (typeof value === 'number') {
		if (!Number.isFinite(value)) throw new TypeError('extraBody numbers must be finite');
		return value;
	}
	if (typeof value !== 'object') throw new TypeError('extraBody must be JSON-serializable');
	if (active.has(value)) throw new TypeError('extraBody must not contain cycles');
	active.add(value);
	try {
		if (Array.isArray(value)) return Array.from(value, (item) => cloneJson(item, active));
		const prototype = Object.getPrototypeOf(value);
		if (prototype !== Object.prototype && prototype !== null) {
			throw new TypeError('extraBody may only hold plain objects and arrays');
		}
		const copy: Record<string, unknown> = {};
		for (const key of Reflect.ownKeys(value)) {
			if (typeof key !== 'string') throw new TypeError('extraBody keys must be strings');
			if (key === '__proto__') throw new TypeError('extraBody must not set __proto__');
			const descriptor = Object.getOwnPropertyDescriptor(value, key);
			if (!descriptor || !('value' in descriptor)) {
				throw new TypeError('extraBody must not use accessor properties');
			}
			if (descriptor.enumerable) copy[key] = cloneJson(descriptor.value, active);
		}
		return copy;
	} finally {
		active.delete(value);
	}
}

function copyExtraBody(value: unknown): Record<string, unknown> {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		throw new TypeError('extraBody must be a plain object');
	}
	const copy = cloneJson(value, new Set()) as Record<string, unknown>;
	for (const key of RESERVED_BODY_KEYS) {
		if (Object.hasOwn(copy, key)) throw new TypeError(`extraBody must not set ${key}`);
	}
	return copy;
}

export function openAICompatible(options: OpenAICompatibleOptions = {}): ChatProvider {
	const name = options.name ?? 'groq';
	const baseUrl = options.baseUrl ?? GROQ_BASE_URL;
	const models = options.models ?? [DEFAULT_MODEL];
	const temperature = options.temperature ?? DEFAULT_OPENAI_COMPATIBLE_TEMPERATURE;
	const maxTokens = options.maxTokens ?? DEFAULT_MAX_TOKENS;
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const firstByteTimeoutMs = options.firstByteTimeoutMs;
	const keys = options.keys ?? [];
	const now = options.now ?? Date.now;
	if (typeof name !== 'string' || !name) throw new TypeError('name must be a non-empty string');
	if (typeof baseUrl !== 'string' || !baseUrl) throw new TypeError('baseUrl must be non-empty');
	if (
		!Array.isArray(models) ||
		models.length === 0 ||
		!models.every((model) => typeof model === 'string' && model)
	) {
		throw new TypeError('models must be a non-empty list of model names');
	}
	if (!isCount(temperature) || temperature < 0) {
		throw new TypeError('temperature must be a non-negative number');
	}
	if (!Number.isSafeInteger(maxTokens) || maxTokens <= 0) {
		throw new TypeError('maxTokens must be a positive integer');
	}
	if (!positive(timeoutMs)) throw new TypeError('timeoutMs must be a positive number');
	if (firstByteTimeoutMs !== undefined && !positive(firstByteTimeoutMs)) {
		throw new TypeError('firstByteTimeoutMs must be a positive number');
	}
	const idleTimeoutMs = options.idleTimeoutMs;
	if (idleTimeoutMs !== undefined && !positive(idleTimeoutMs)) {
		throw new TypeError('idleTimeoutMs must be a positive number');
	}
	const maxOutputChars = options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
	if (!Number.isSafeInteger(maxOutputChars) || maxOutputChars <= 0) {
		throw new TypeError('maxOutputChars must be a positive integer');
	}
	if (
		options.maxSseLineChars !== undefined &&
		(!Number.isSafeInteger(options.maxSseLineChars) || options.maxSseLineChars <= 0)
	) {
		throw new TypeError('maxSseLineChars must be a positive integer');
	}
	if (
		options.maxStreamBytes !== undefined &&
		(!Number.isSafeInteger(options.maxStreamBytes) || options.maxStreamBytes <= 0)
	) {
		throw new TypeError('maxStreamBytes must be a positive integer');
	}
	const extraBody = options.extraBody === undefined ? {} : copyExtraBody(options.extraBody);
	const strictTools = options.strictTools ?? false;
	if (typeof strictTools !== 'boolean') throw new TypeError('strictTools must be a boolean');
	const keyCount = Math.max(keys.length, 1);
	const maxAttempts = options.maxAttempts ?? keyCount * models.length;
	if (!Number.isSafeInteger(maxAttempts) || maxAttempts <= 0) {
		throw new TypeError('maxAttempts must be a positive integer');
	}
	const ring: Keyring | null =
		keys.length > 0 ? createKeyring(keys, { now, ...options.keyring }) : null;
	const url = `${baseUrl.replace(/\/+$/, '')}/chat/completions`;
	const send = options.fetch ?? ((input, init) => globalThis.fetch(input, init));

	function emit(event: ProviderEvent): void {
		const sink = options.onEvent;
		if (!sink) return;
		try {
			void Promise.resolve(sink(event)).catch(() => undefined);
		} catch {
			return;
		}
	}

	function abortedError(cause?: unknown): ProviderError {
		return new ProviderError('ABORTED', name, { cause });
	}

	function eventFor(
		model: string,
		outcome: ProviderAttemptOutcome,
		started: number,
		details: {
			status?: number;
			headroom?: KeyHeadroom;
			keyIndex?: number;
			inputTokens?: number;
			outputTokens?: number;
			phase?: ProviderTimeoutPhase;
		}
	): ProviderEvent {
		const { headroom } = details;
		const event: ProviderEvent = {
			kind: 'attempt',
			provider: name,
			model,
			outcome,
			durationMs: now() - started
		};
		const keyIndex = details.keyIndex ?? headroom?.keyIndex;
		if (keyIndex !== undefined) event.keyIndex = keyIndex;
		if (details.status !== undefined) event.status = details.status;
		if (headroom?.remainingRequests !== undefined) {
			event.remainingRequests = headroom.remainingRequests;
		}
		if (headroom?.remainingTokens !== undefined) event.remainingTokens = headroom.remainingTokens;
		if (headroom?.resetRequestsMs !== undefined) event.resetRequestsMs = headroom.resetRequestsMs;
		if (headroom?.resetTokensMs !== undefined) event.resetTokensMs = headroom.resetTokensMs;
		if (headroom?.cooldownMs !== undefined) event.cooldownMs = headroom.cooldownMs;
		if (details.inputTokens !== undefined) event.inputTokens = details.inputTokens;
		if (details.outputTokens !== undefined) event.outputTokens = details.outputTokens;
		if (details.phase !== undefined) event.phase = details.phase;
		return event;
	}

	async function obtain(
		model: string,
		exclude: Set<number>,
		signal: AbortSignal | undefined
	): Promise<{ lease: KeyLease | null; keyless?: boolean; retryAfterMs?: number }> {
		if (!ring) return exclude.size === 0 ? { lease: null, keyless: true } : { lease: null };
		const pending = ring.acquire(model, exclude);
		if (!signal) return pending;
		let onAbort: () => void = () => undefined;
		const aborted = new Promise<null>((resolve) => {
			onAbort = () => resolve(null);
			signal.addEventListener('abort', onAbort, { once: true });
		});
		try {
			const winner = await Promise.race([pending, aborted]);
			if (winner === null || signal.aborted) {
				void pending.then(
					(late) => {
						if (late.lease) ring.release(late.lease);
					},
					() => undefined
				);
				throw abortedError();
			}
			return winner;
		} finally {
			signal.removeEventListener('abort', onAbort);
		}
	}

	function mapStatus(
		status: number,
		headroom: KeyHeadroom | undefined
	): {
		outcome: ProviderAttemptOutcome;
		end: { kind: 'next-key' | 'next-model' | 'fatal'; failure: Failure };
	} {
		if (status === 429) {
			return {
				outcome: 'rate_limited',
				end: {
					kind: 'next-key',
					failure: {
						code: 'RATE_LIMITED',
						status,
						...(headroom?.cooldownMs !== undefined ? { retryAfterMs: headroom.cooldownMs } : {})
					}
				}
			};
		}
		if (status === 401 || status === 403) {
			return {
				outcome: 'unauthorized',
				end: { kind: 'next-key', failure: { code: 'UNAUTHORIZED', status } }
			};
		}
		if (status === 400 || status === 413 || status === 422) {
			return {
				outcome: 'bad_request',
				end: { kind: 'fatal', failure: { code: 'BAD_REQUEST', status } }
			};
		}
		return {
			outcome: 'unavailable',
			end: { kind: 'next-model', failure: { code: 'UNAVAILABLE', status } }
		};
	}

	async function attempt(
		model: string,
		body: string,
		withTools: boolean,
		lease: KeyLease | null,
		signal: AbortSignal | undefined
	): Promise<AttemptResult> {
		const started = now();
		const controller = new AbortController();
		let timedOut = false;
		let phase: ProviderTimeoutPhase | undefined;
		const timer = setTimeout(() => {
			timedOut = true;
			phase ??= 'total';
			controller.abort();
		}, timeoutMs);
		const firstByteTimer =
			firstByteTimeoutMs === undefined
				? undefined
				: setTimeout(() => {
						timedOut = true;
						phase ??= 'first_byte';
						controller.abort();
					}, firstByteTimeoutMs);
		const onCaller = () => controller.abort();
		signal?.addEventListener('abort', onCaller, { once: true });
		const headers: Record<string, string> = {
			'Content-Type': 'application/json',
			...options.headers
		};
		if (lease) headers.Authorization = `Bearer ${lease.key}`;

		let status = 0;
		let responseHeaders: Headers | null = null;
		let text = '';
		try {
			const response = await send(url, {
				method: 'POST',
				headers,
				body,
				signal: controller.signal
			});
			clearTimeout(firstByteTimer);
			status = response.status;
			responseHeaders = response.headers;
			if (response.ok) text = await response.text();
			else void response.body?.cancel().catch(() => undefined);
		} catch (cause) {
			if (lease) ring?.release(lease);
			const code: ProviderErrorCode = signal?.aborted
				? 'ABORTED'
				: timedOut
					? 'TIMEOUT'
					: 'UNAVAILABLE';
			const outcome: ProviderAttemptOutcome =
				code === 'ABORTED' ? 'aborted' : code === 'TIMEOUT' ? 'timeout' : 'unavailable';
			emit(
				eventFor(model, outcome, started, {
					keyIndex: lease?.index,
					...(code === 'TIMEOUT' && phase ? { phase } : {})
				})
			);
			if (code === 'ABORTED') return { kind: 'fatal', failure: { code, cause } };
			return { kind: 'next-model', failure: { code, cause } };
		} finally {
			clearTimeout(timer);
			clearTimeout(firstByteTimer);
			signal?.removeEventListener('abort', onCaller);
		}

		const headroom =
			lease && ring ? await ring.record(lease, { status, headers: responseHeaders }) : undefined;
		const report = (
			outcome: ProviderAttemptOutcome,
			extra: { inputTokens?: number; outputTokens?: number } = {}
		) =>
			emit(
				eventFor(model, outcome, started, { status, headroom, keyIndex: lease?.index, ...extra })
			);

		if (status >= 200 && status < 300) {
			let parsed: ReturnType<typeof parseCompletion> = null;
			try {
				parsed = parseCompletion(JSON.parse(text), withTools);
			} catch {
				parsed = null;
			}
			if (!parsed) {
				report('unavailable');
				return { kind: 'next-model', failure: { code: 'UNAVAILABLE', status } };
			}
			report('ok', parsed);
			return {
				kind: 'ok',
				result: {
					text: parsed.text,
					provider: name,
					model,
					...(lease ? { keyIndex: lease.index } : {}),
					...(parsed.toolCalls.length > 0 ? { toolCalls: parsed.toolCalls } : {}),
					...(parsed.inputTokens !== undefined ? { inputTokens: parsed.inputTokens } : {}),
					...(parsed.outputTokens !== undefined ? { outputTokens: parsed.outputTokens } : {})
				}
			};
		}
		const mapped = mapStatus(status, headroom);
		report(mapped.outcome);
		return mapped.end;
	}

	function buildBody(
		model: string,
		request: ProviderRequest,
		tools: ReadonlyArray<ProviderTool> | null,
		rounds: ReadonlyArray<ProviderToolRound>,
		streaming: boolean
	): string {
		const extraStreamOptions = extraBody.stream_options;
		return JSON.stringify({
			...extraBody,
			model,
			messages: [
				...(request.system ? [{ role: 'system', content: request.system }] : []),
				...request.messages,
				...wireRounds(rounds)
			],
			temperature,
			max_tokens: request.maxTokens ?? maxTokens,
			stream: streaming,
			...(streaming
				? {
						stream_options: {
							...(typeof extraStreamOptions === 'object' &&
							extraStreamOptions !== null &&
							!Array.isArray(extraStreamOptions)
								? extraStreamOptions
								: {}),
							include_usage: true
						}
					}
				: {}),
			...(tools
				? {
						tools: wireTools(tools, strictTools),
						...(request.toolChoice === 'none' ? { tool_choice: 'none' } : {})
					}
				: {})
		});
	}

	async function generate(request: ProviderRequest): Promise<ProviderResult> {
		const signal = request.signal;
		if (signal?.aborted) throw abortedError();
		const toolRequest = readToolRequest(request);
		if (toolRequest === 'invalid') throw new ProviderError('BAD_REQUEST', name);
		const tools = toolRequest?.tools ?? null;
		const rounds = toolRequest?.rounds ?? [];
		const waits: number[] = [];
		let attempts = 0;
		let last: Failure | null = null;

		search: for (const model of models) {
			const body = buildBody(model, request, tools, rounds, false);
			const exclude = new Set<number>();
			for (;;) {
				if (attempts >= maxAttempts) break search;
				const taken = await obtain(model, exclude, signal);
				if (!taken.lease && !taken.keyless) {
					if (taken.retryAfterMs !== undefined) {
						waits.push(taken.retryAfterMs);
						last = { code: 'RATE_LIMITED', retryAfterMs: taken.retryAfterMs };
						emit({
							kind: 'exhausted',
							provider: name,
							model,
							retryAfterMs: taken.retryAfterMs
						});
					}
					break;
				}
				attempts += 1;
				const lease = taken.lease;
				if (lease) exclude.add(lease.index);
				const outcome = await attempt(model, body, tools !== null, lease, signal);
				if (outcome.kind === 'ok') return outcome.result;
				last = outcome.failure;
				if (outcome.failure.retryAfterMs !== undefined) waits.push(outcome.failure.retryAfterMs);
				if (outcome.kind === 'fatal') break search;
				if (outcome.kind === 'next-model' || !lease) break;
			}
		}

		const failure = last ?? { code: 'UNAVAILABLE' as const };
		if (failure.code === 'ABORTED') throw abortedError(failure.cause);
		const retryAfterMs =
			failure.code === 'RATE_LIMITED' && waits.length > 0 ? Math.min(...waits) : undefined;
		throw new ProviderError(failure.code, name, {
			status: failure.status,
			retryAfterMs,
			cause: failure.cause,
			category: failure.category
		});
	}

	function failureError(failure: Failure): ProviderError {
		return new ProviderError(failure.code, name, {
			status: failure.status,
			retryAfterMs: failure.retryAfterMs,
			cause: failure.cause,
			category: failure.category
		});
	}

	async function* attemptStream(
		model: string,
		body: string,
		withTools: boolean,
		lease: KeyLease | null,
		signal: AbortSignal | undefined
	): AsyncGenerator<ProviderStreamEvent, StreamAttemptEnd, undefined> {
		const started = now();
		const controller = new AbortController();
		let timedOut = false;
		let phase: ProviderTimeoutPhase | undefined;
		let emitted = false;
		let closed = false;
		let reported = false;
		let status = 0;
		let headroom: KeyHeadroom | undefined;
		let malformed = 0;
		let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
		let idleTimer: ReturnType<typeof setTimeout> | undefined;
		let firstTimer: ReturnType<typeof setTimeout> | undefined;

		function until<T>(pending: Promise<T>): Promise<T | 'stopped'> {
			if (controller.signal.aborted) {
				pending.then(
					() => undefined,
					() => undefined
				);
				return Promise.resolve('stopped');
			}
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
			if (reader) void reader.cancel().catch(() => undefined);
			controller.abort();
			if (lease) ring?.release(lease);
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
			extra: { inputTokens?: number; outputTokens?: number; phase?: ProviderTimeoutPhase } = {}
		): void {
			if (reported) return;
			reported = true;
			emit({
				...eventFor(model, outcome, started, {
					status: status > 0 ? status : undefined,
					headroom,
					keyIndex: lease?.index,
					...extra
				}),
				streamed: true,
				...(malformed > 0 ? { malformedChunks: malformed } : {})
			});
		}

		function stop(
			kind: 'next-key' | 'next-model' | 'fatal',
			failure: Failure,
			outcome: ProviderAttemptOutcome,
			extra: { phase?: ProviderTimeoutPhase } = {}
		): StreamAttemptEnd {
			report(outcome, extra);
			if (emitted) throw failureError(failure);
			return { kind, failure } as StreamAttemptEnd;
		}

		function interruption(cause?: unknown): StreamAttemptEnd {
			if (signal?.aborted) return stop('fatal', { code: 'ABORTED', cause }, 'aborted');
			return stop('next-model', { code: 'TIMEOUT', cause }, 'timeout', phase ? { phase } : {});
		}

		function broken(category: string, cause?: unknown): StreamAttemptEnd {
			return stop('next-model', { code: 'UNAVAILABLE', category, cause }, 'unavailable');
		}

		try {
			let response: Response;
			try {
				const pending = send(url, {
					method: 'POST',
					headers: {
						'Content-Type': 'application/json',
						...options.headers,
						...(lease ? { Authorization: `Bearer ${lease.key}` } : {})
					},
					body,
					signal: controller.signal
				});
				const first = await until(pending);
				if (first === 'stopped') {
					void pending.then(
						(late) => void late.body?.cancel().catch(() => undefined),
						() => undefined
					);
					return interruption();
				}
				response = first;
			} catch (cause) {
				if (interrupted()) return interruption(cause);
				return stop('next-model', { code: 'UNAVAILABLE', cause }, 'unavailable');
			}
			status = response.status;
			if (lease && ring) {
				const recorded = await until(ring.record(lease, { status, headers: response.headers }));
				if (recorded !== 'stopped') headroom = recorded;
			}
			if (interrupted()) {
				void response.body?.cancel().catch(() => undefined);
				return interruption();
			}
			if (status < 200 || status >= 300) {
				void response.body?.cancel().catch(() => undefined);
				const mapped = mapStatus(status, headroom);
				return stop(mapped.end.kind, mapped.end.failure, mapped.outcome);
			}
			if (!response.body) return broken('no_body');

			reader = response.body.getReader();
			const parser = createSseParser({
				maxLineChars: options.maxSseLineChars,
				maxStreamBytes: options.maxStreamBytes
			});
			const state = createOpenAIStreamReader({ withTools, maxOutputChars });
			let sawDone = false;
			let sawFirst = false;
			let sawText = false;

			while (!sawDone) {
				if (idleTimeoutMs !== undefined) {
					idleTimer = setTimeout(() => trip('idle'), idleTimeoutMs);
				}
				let chunk: ReadableStreamReadResult<Uint8Array> | 'stopped';
				try {
					chunk = await until(reader.read());
				} catch (cause) {
					clearTimeout(idleTimer);
					if (interrupted()) return interruption(cause);
					return broken('read_error', cause);
				}
				clearTimeout(idleTimer);
				if (chunk === 'stopped' || interrupted()) return interruption();
				let messages: SseMessage[];
				try {
					messages = chunk.done ? parser.end() : parser.push(chunk.value);
				} catch (cause) {
					return broken(
						cause instanceof SseLimitError
							? cause.code === 'LINE_TOO_LONG'
								? 'line_limit'
								: 'stream_limit'
							: 'bad_chunk',
						cause
					);
				}
				for (const message of messages) {
					const step = state.push(message.data);
					malformed = state.malformed;
					if (step.failed) return broken('stream_error');
					if (step.overLimit) return broken('output_limit');
					if (step.parsed && !sawFirst) {
						sawFirst = true;
						clearTimeout(firstTimer);
					}
					if (step.text !== '') {
						if (step.text.trim() !== '') sawText = true;
						emitted = true;
						yield { type: 'delta', text: step.text };
						if (interrupted()) return interruption();
					}
					if (step.done) {
						sawDone = true;
						break;
					}
				}
				if (chunk.done) break;
			}

			const summary = state.summary();
			malformed = summary.malformed;
			if (!sawDone && !summary.finished) return broken('truncated');
			if (!sawText && summary.toolCalls.length === 0) return broken('empty');
			report('ok', {
				...(summary.inputTokens !== undefined ? { inputTokens: summary.inputTokens } : {}),
				...(summary.outputTokens !== undefined ? { outputTokens: summary.outputTokens } : {})
			});
			close();
			if (summary.toolCalls.length > 0) {
				yield { type: 'tool_calls', calls: summary.toolCalls };
			}
			if (summary.inputTokens !== undefined || summary.outputTokens !== undefined) {
				yield {
					type: 'usage',
					...(summary.inputTokens !== undefined ? { inputTokens: summary.inputTokens } : {}),
					...(summary.outputTokens !== undefined ? { outputTokens: summary.outputTokens } : {})
				};
			}
			yield {
				type: 'done',
				provider: name,
				model,
				...(lease ? { keyIndex: lease.index } : {})
			};
			return { kind: 'complete' };
		} finally {
			close();
			if (!reported) report('aborted');
		}
	}

	async function* stream(
		request: ProviderRequest
	): AsyncGenerator<ProviderStreamEvent, void, undefined> {
		const signal = request.signal;
		if (signal?.aborted) throw abortedError();
		const toolRequest = readToolRequest(request);
		if (toolRequest === 'invalid') throw new ProviderError('BAD_REQUEST', name);
		const tools = toolRequest?.tools ?? null;
		const rounds = toolRequest?.rounds ?? [];
		const waits: number[] = [];
		let attempts = 0;
		let last: Failure | null = null;

		search: for (const model of models) {
			const body = buildBody(model, request, tools, rounds, true);
			const exclude = new Set<number>();
			for (;;) {
				if (attempts >= maxAttempts) break search;
				const taken = await obtain(model, exclude, signal);
				if (!taken.lease && !taken.keyless) {
					if (taken.retryAfterMs !== undefined) {
						waits.push(taken.retryAfterMs);
						last = { code: 'RATE_LIMITED', retryAfterMs: taken.retryAfterMs };
						emit({
							kind: 'exhausted',
							provider: name,
							model,
							retryAfterMs: taken.retryAfterMs
						});
					}
					break;
				}
				attempts += 1;
				const lease = taken.lease;
				if (lease) exclude.add(lease.index);
				const outcome = yield* attemptStream(model, body, tools !== null, lease, signal);
				if (outcome.kind === 'complete') return;
				last = outcome.failure;
				if (outcome.failure.retryAfterMs !== undefined) waits.push(outcome.failure.retryAfterMs);
				if (outcome.kind === 'fatal') break search;
				if (outcome.kind === 'next-model' || !lease) break;
			}
		}

		const failure = last ?? { code: 'UNAVAILABLE' as const };
		if (failure.code === 'ABORTED') throw abortedError(failure.cause);
		const retryAfterMs =
			failure.code === 'RATE_LIMITED' && waits.length > 0 ? Math.min(...waits) : undefined;
		throw failureError({ ...failure, retryAfterMs });
	}

	return { name, generate, stream };
}
