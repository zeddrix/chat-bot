import { ProviderError } from '../providers/errors.js';
import { streamOf } from '../providers/stream-fallback.js';
import type {
	ChatProvider,
	ProviderRequest,
	ProviderStreamEvent,
	ProviderToolCall,
	ProviderToolResult
} from '../providers/types.js';
import { createToolSession, type ResolvedToolOptions, type ToolSession } from './engine.js';
import { ToolLoopError } from './errors.js';
import type { ToolRegistry } from './registry.js';

const MAX_STEP_BUFFER_CHARS = 262_144;
const MAX_STEP_CALLS = 16;

interface StepRead {
	deltas: string[];
	calls: ProviderToolCall[];
	inputTokens: number | undefined;
	outputTokens: number | undefined;
	done: { provider: string; model: string; keyIndex?: number };
}

async function readStep(
	provider: ChatProvider,
	request: ProviderRequest,
	session: ToolSession
): Promise<StepRead> {
	const deltas: string[] = [];
	const calls: ProviderToolCall[] = [];
	let chars = 0;
	let inputTokens: number | undefined;
	let outputTokens: number | undefined;
	let done: StepRead['done'] | undefined;
	for await (const event of streamOf(provider, request)) {
		if (session.signal?.aborted) throw session.aborted();
		if (event.type === 'delta') {
			chars += event.text.length;
			if (chars > MAX_STEP_BUFFER_CHARS) {
				throw new ProviderError('UNAVAILABLE', provider.name, { category: 'output_limit' });
			}
			deltas.push(event.text);
		} else if (event.type === 'tool_calls') {
			if (Array.isArray(event.calls)) calls.push(...event.calls.slice(0, MAX_STEP_CALLS));
		} else if (event.type === 'usage') {
			if (typeof event.inputTokens === 'number') {
				inputTokens = (inputTokens ?? 0) + event.inputTokens;
			}
			if (typeof event.outputTokens === 'number') {
				outputTokens = (outputTokens ?? 0) + event.outputTokens;
			}
		} else if (event.type === 'done') {
			done = {
				provider: event.provider,
				model: event.model,
				...(event.keyIndex !== undefined ? { keyIndex: event.keyIndex } : {})
			};
			break;
		}
	}
	if (!done) throw new ProviderError('UNAVAILABLE', provider.name, { category: 'truncated' });
	return { deltas, calls, inputTokens, outputTokens, done };
}

export async function* executeToolStream(
	provider: ChatProvider,
	request: ProviderRequest,
	registry: ToolRegistry,
	o: ResolvedToolOptions
): AsyncGenerator<ProviderStreamEvent, void, undefined> {
	const session = createToolSession(provider, request, registry, o);

	for (let step = 1; step <= session.maxSteps; step += 1) {
		if (session.signal?.aborted) throw session.aborted();
		const final = step === session.maxSteps;
		const started = session.now();
		const read = await readStep(provider, session.stepRequest(final), session);
		const calls = session.readCalls(read.calls);
		session.emit({
			kind: 'step',
			step,
			durationMs: session.now() - started,
			calls: calls.length,
			final
		});
		session.addUsage(read.inputTokens, read.outputTokens);
		if (calls.length === 0) {
			for (const text of read.deltas) yield { type: 'delta', text };
			const totals = session.totals();
			if (totals.inputTokens !== undefined || totals.outputTokens !== undefined) {
				yield { type: 'usage', ...totals };
			}
			yield { type: 'done', ...read.done, requests: step };
			return;
		}
		if (final) throw new ToolLoopError('STEP_LIMIT');
		const echoed: ProviderToolCall[] = [];
		const results: ProviderToolResult[] = [];
		for (const [index, call] of calls.entries()) {
			const outcome = await session.runCall(step, index, call);
			echoed.push(outcome.echoed);
			results.push(outcome.result);
		}
		session.commit(read.deltas.join(''), echoed, results);
	}
	throw new ToolLoopError('STEP_LIMIT');
}
