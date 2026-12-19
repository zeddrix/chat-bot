import { ProviderError } from '../providers/errors.js';
import { streamOf } from '../providers/stream-fallback.js';
import { createToolSession } from './engine.js';
import { ToolLoopError } from './errors.js';
const MAX_STEP_BUFFER_CHARS = 262_144;
const MAX_STEP_CALLS = 16;
async function readStep(provider, request, session) {
    const deltas = [];
    const calls = [];
    let chars = 0;
    let inputTokens;
    let outputTokens;
    let done;
    for await (const event of streamOf(provider, request)) {
        if (session.signal?.aborted)
            throw session.aborted();
        if (event.type === 'delta') {
            chars += event.text.length;
            if (chars > MAX_STEP_BUFFER_CHARS) {
                throw new ProviderError('UNAVAILABLE', provider.name, { category: 'output_limit' });
            }
            deltas.push(event.text);
        }
        else if (event.type === 'tool_calls') {
            if (Array.isArray(event.calls))
                calls.push(...event.calls.slice(0, MAX_STEP_CALLS));
        }
        else if (event.type === 'usage') {
            if (typeof event.inputTokens === 'number') {
                inputTokens = (inputTokens ?? 0) + event.inputTokens;
            }
            if (typeof event.outputTokens === 'number') {
                outputTokens = (outputTokens ?? 0) + event.outputTokens;
            }
        }
        else if (event.type === 'done') {
            done = {
                provider: event.provider,
                model: event.model,
                ...(event.keyIndex !== undefined ? { keyIndex: event.keyIndex } : {})
            };
            break;
        }
    }
    if (!done)
        throw new ProviderError('UNAVAILABLE', provider.name, { category: 'truncated' });
    return { deltas, calls, inputTokens, outputTokens, done };
}
export async function* executeToolStream(provider, request, registry, o) {
    const session = createToolSession(provider, request, registry, o);
    for (let step = 1; step <= session.maxSteps; step += 1) {
        if (session.signal?.aborted)
            throw session.aborted();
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
            for (const text of read.deltas)
                yield { type: 'delta', text };
            const totals = session.totals();
            if (totals.inputTokens !== undefined || totals.outputTokens !== undefined) {
                yield { type: 'usage', ...totals };
            }
            yield { type: 'done', ...read.done, requests: step };
            return;
        }
        if (final)
            throw new ToolLoopError('STEP_LIMIT');
        const echoed = [];
        const results = [];
        for (const [index, call] of calls.entries()) {
            const outcome = await session.runCall(step, index, call);
            echoed.push(outcome.echoed);
            results.push(outcome.result);
        }
        session.commit(read.deltas.join(''), echoed, results);
    }
    throw new ToolLoopError('STEP_LIMIT');
}
