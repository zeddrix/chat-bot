import type { ChatContext } from '../core/types.js';
import { ProviderError } from '../providers/errors.js';
import type {
	ChatProvider,
	ProviderRequest,
	ProviderResult,
	ProviderToolCall,
	ProviderToolResult,
	ProviderToolRound
} from '../providers/types.js';
import {
	DEFAULT_MAX_ARGUMENT_CHARS,
	DEFAULT_MAX_TOOL_CALLS,
	DEFAULT_MAX_TOOL_STEPS,
	MAX_ARGUMENT_CHARS_CEILING,
	MAX_ARGUMENT_DEPTH,
	MAX_TOOL_CALLS_CEILING,
	MAX_TOOL_STEPS_CEILING,
	TOOL_SYSTEM_RULES
} from './constants.js';
import { ToolLoopError } from './errors.js';
import { parseBoundedJson } from './json.js';
import { capToolText, renderToolError, renderToolResult } from './render.js';
import { TOOL_NAME, type CompiledTool, type ToolRegistry } from './registry.js';
import { validateToolArguments } from './schema.js';
import type { ToolArgumentIssue, ToolErrorCode, ToolEvent, ToolLoopOptions } from './types.js';

const MAX_CALLS_PER_STEP = 16;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const INVALID_TOOL_NAME = 'invalid_tool';

export interface ResolvedToolOptions {
	maxSteps: number;
	maxToolCalls: number;
	maxArgumentChars: number;
	ctx: ChatContext | undefined;
	onEvent: ((event: ToolEvent) => void | Promise<void>) | undefined;
	now: () => number;
}

function integer(value: unknown, fallback: number, name: string, min: number, max: number): number {
	if (value === undefined) return fallback;
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
		throw new TypeError(`${name} must be an integer from ${min} to ${max}`);
	}
	return value;
}

export function resolveToolOptions(options: unknown = {}): ResolvedToolOptions {
	if (typeof options !== 'object' || options === null || Array.isArray(options)) {
		throw new TypeError('tool options must be an object');
	}
	const o = options as ToolLoopOptions;
	if (o.onEvent !== undefined && typeof o.onEvent !== 'function') {
		throw new TypeError('onEvent must be a function');
	}
	if (o.now !== undefined && typeof o.now !== 'function') {
		throw new TypeError('now must be a function');
	}
	if (o.ctx !== undefined && (typeof o.ctx !== 'object' || o.ctx === null)) {
		throw new TypeError('ctx must be an object');
	}
	return {
		maxSteps: integer(o.maxSteps, DEFAULT_MAX_TOOL_STEPS, 'maxSteps', 2, MAX_TOOL_STEPS_CEILING),
		maxToolCalls: integer(
			o.maxToolCalls,
			DEFAULT_MAX_TOOL_CALLS,
			'maxToolCalls',
			1,
			MAX_TOOL_CALLS_CEILING
		),
		maxArgumentChars: integer(
			o.maxArgumentChars,
			DEFAULT_MAX_ARGUMENT_CHARS,
			'maxArgumentChars',
			1,
			MAX_ARGUMENT_CHARS_CEILING
		),
		ctx: o.ctx,
		onEvent: o.onEvent,
		now: o.now ?? Date.now
	};
}

type RunOutcome =
	| { kind: 'value'; value: unknown }
	| { kind: 'failed' }
	| { kind: 'timeout' }
	| { kind: 'aborted' };

async function runTool(
	tool: CompiledTool,
	args: Record<string, unknown>,
	ctx: ChatContext,
	caller: AbortSignal | undefined
): Promise<RunOutcome> {
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let onAbort: (() => void) | undefined;
	const interrupted = new Promise<RunOutcome>((resolve) => {
		timer = setTimeout(() => {
			controller.abort();
			resolve({ kind: 'timeout' });
		}, tool.timeoutMs);
		if (caller) {
			onAbort = () => {
				controller.abort();
				resolve({ kind: 'aborted' });
			};
			caller.addEventListener('abort', onAbort, { once: true });
		}
	});
	const running = (async () => tool.run(args, { ctx, signal: controller.signal }))().then(
		(value): RunOutcome => ({ kind: 'value', value }),
		(): RunOutcome => ({ kind: 'failed' })
	);
	try {
		return await Promise.race([running, interrupted]);
	} finally {
		clearTimeout(timer);
		if (caller && onAbort) caller.removeEventListener('abort', onAbort);
	}
}

function readCalls(value: unknown): ProviderToolCall[] {
	if (!Array.isArray(value)) return [];
	const calls: ProviderToolCall[] = [];
	for (const entry of value.slice(0, MAX_CALLS_PER_STEP)) {
		if (typeof entry !== 'object' || entry === null) continue;
		const call = entry as Partial<ProviderToolCall>;
		calls.push({
			id: typeof call.id === 'string' ? call.id : '',
			name: typeof call.name === 'string' ? call.name : '',
			arguments: typeof call.arguments === 'string' ? call.arguments : ''
		});
	}
	return calls;
}

function canonicalIdFor(raw: string, step: number, index: number, used: Set<string>): string {
	let id = ID_PATTERN.test(raw) && !used.has(raw) ? raw : `call_${step}_${index}`;
	for (let attempt = 1; used.has(id); attempt += 1) id = `call_${step}_${index}_${attempt}`;
	used.add(id);
	return id;
}

interface Handled {
	args: string;
	result: ProviderToolResult;
	tool?: string;
	code?: ToolErrorCode;
}

export interface ToolCallOutcome {
	echoed: ProviderToolCall;
	result: ProviderToolResult;
	name: string;
	ok: boolean;
}

export interface ToolSession {
	readonly signal: AbortSignal | undefined;
	readonly maxSteps: number;
	aborted(): ProviderError;
	emit(event: ToolEvent): void;
	now(): number;
	stepRequest(final: boolean): ProviderRequest;
	addUsage(inputTokens: unknown, outputTokens: unknown): void;
	totals(): { inputTokens?: number; outputTokens?: number };
	readCalls(value: unknown): ProviderToolCall[];
	runCall(step: number, index: number, call: ProviderToolCall): Promise<ToolCallOutcome>;
	commit(text: string, calls: ProviderToolCall[], results: ProviderToolResult[]): void;
}

export function createToolSession(
	provider: ChatProvider,
	request: ProviderRequest,
	registry: ToolRegistry,
	o: ResolvedToolOptions
): ToolSession {
	const signal = request.signal;
	const ctx: ChatContext = o.ctx ?? { userId: null };
	const rounds: ProviderToolRound[] = [];
	const usedIds = new Set<string>();
	const seen = new Set<string>();
	const system = request.system ? `${request.system}\n\n${TOOL_SYSTEM_RULES}` : TOOL_SYSTEM_RULES;
	let processed = 0;
	let inputTokens: number | undefined;
	let outputTokens: number | undefined;

	function emit(event: ToolEvent): void {
		const sink = o.onEvent;
		if (!sink) return;
		try {
			void Promise.resolve(sink(event)).catch(() => undefined);
		} catch {
			return;
		}
	}

	function aborted(): ProviderError {
		return new ProviderError('ABORTED', provider.name);
	}

	function failure(name: string, code: ToolErrorCode, issues?: ToolArgumentIssue[]): Handled {
		return {
			args: '{}',
			result: { content: renderToolError(name, code, issues), isError: true },
			code
		};
	}

	async function handle(call: ProviderToolCall): Promise<Handled & { echo: string }> {
		const echo = TOOL_NAME.test(call.name) ? call.name : INVALID_TOOL_NAME;
		const tool = registry.tools.get(call.name);
		const label = tool?.name ?? 'unknown';
		const withTool = (handled: Handled): Handled & { echo: string } => ({
			...handled,
			echo,
			...(tool ? { tool: tool.name } : {})
		});
		if (processed >= o.maxToolCalls) return withTool(failure(label, 'TOOL_LIMIT'));
		processed += 1;
		if (!tool) return withTool(failure(label, 'UNKNOWN_TOOL'));
		const parsed = parseBoundedJson(call.arguments.trim() === '' ? '{}' : call.arguments, {
			maxChars: o.maxArgumentChars,
			maxDepth: MAX_ARGUMENT_DEPTH
		});
		if (!parsed.ok) return withTool(failure(label, 'INVALID_ARGUMENTS'));
		const checked = validateToolArguments(tool.schema, parsed.value);
		if (!checked.ok) return withTool(failure(label, 'INVALID_ARGUMENTS', checked.issues));
		const canonical = JSON.stringify(checked.value);
		const key = `${tool.name}\n${canonical}`;
		if (seen.has(key)) return withTool({ ...failure(label, 'DUPLICATE_CALL'), args: canonical });
		seen.add(key);
		const outcome = await runTool(tool, checked.value, ctx, signal);
		if (outcome.kind === 'aborted') throw aborted();
		if (outcome.kind === 'timeout')
			return withTool({ ...failure(label, 'TIMEOUT'), args: canonical });
		if (outcome.kind === 'failed')
			return withTool({ ...failure(label, 'FAILED'), args: canonical });
		let json: string | undefined;
		try {
			json = JSON.stringify(outcome.value);
		} catch {
			json = undefined;
		}
		if (typeof json !== 'string') {
			return withTool({ ...failure(label, 'INVALID_RESULT'), args: canonical });
		}
		const capped = capToolText(json, tool.maxResultChars);
		return withTool({
			args: canonical,
			result: { content: renderToolResult(label, 'ok', capped.text, capped.truncated) },
			tool: tool.name
		});
	}

	return {
		signal,
		maxSteps: o.maxSteps,
		aborted,
		emit,
		now: o.now,
		stepRequest(final) {
			return {
				messages: request.messages,
				system,
				...(request.maxTokens !== undefined ? { maxTokens: request.maxTokens } : {}),
				...(signal ? { signal } : {}),
				tools: [...registry.wire],
				...(final ? { toolChoice: 'none' as const } : {}),
				...(rounds.length > 0 ? { toolRounds: [...rounds] } : {})
			};
		},
		addUsage(input, output) {
			if (typeof input === 'number') inputTokens = (inputTokens ?? 0) + input;
			if (typeof output === 'number') outputTokens = (outputTokens ?? 0) + output;
		},
		totals() {
			return {
				...(inputTokens !== undefined ? { inputTokens } : {}),
				...(outputTokens !== undefined ? { outputTokens } : {})
			};
		},
		readCalls,
		async runCall(step, index, call) {
			if (signal?.aborted) throw aborted();
			const started = o.now();
			const handled = await handle(call);
			const echoed: ProviderToolCall = {
				id: canonicalIdFor(call.id, step, index, usedIds),
				name: handled.echo,
				arguments: handled.args
			};
			emit({
				kind: 'tool',
				step,
				durationMs: o.now() - started,
				ok: handled.code === undefined,
				...(handled.tool !== undefined ? { tool: handled.tool } : {}),
				...(handled.code !== undefined ? { code: handled.code } : {})
			});
			return {
				echoed,
				result: handled.result,
				name: handled.tool ?? 'unknown',
				ok: handled.code === undefined
			};
		},
		commit(text, calls, results) {
			rounds.push({ text, calls, results });
		}
	};
}

export async function executeToolLoop(
	provider: ChatProvider,
	request: ProviderRequest,
	registry: ToolRegistry,
	o: ResolvedToolOptions
): Promise<ProviderResult> {
	const session = createToolSession(provider, request, registry, o);

	for (let step = 1; step <= o.maxSteps; step += 1) {
		if (session.signal?.aborted) throw session.aborted();
		const final = step === o.maxSteps;
		const started = o.now();
		const result = await provider.generate(session.stepRequest(final));
		const calls = session.readCalls(result.toolCalls);
		session.emit({ kind: 'step', step, durationMs: o.now() - started, calls: calls.length, final });
		session.addUsage(result.inputTokens, result.outputTokens);
		if (calls.length === 0) {
			return {
				text: result.text,
				provider: result.provider,
				model: result.model,
				...(result.keyIndex !== undefined ? { keyIndex: result.keyIndex } : {}),
				...session.totals(),
				requests: step
			};
		}
		if (final) throw new ToolLoopError('STEP_LIMIT');
		const echoed: ProviderToolCall[] = [];
		const results: ProviderToolResult[] = [];
		for (const [index, call] of calls.entries()) {
			const outcome = await session.runCall(step, index, call);
			echoed.push(outcome.echoed);
			results.push(outcome.result);
		}
		session.commit(result.text, echoed, results);
	}
	throw new ToolLoopError('STEP_LIMIT');
}
