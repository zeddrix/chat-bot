import { MAX_WIRE_TOOL_CALLS } from './tool-wire.js';
const MAX_TOOL_INDEX = 1023;
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function isCount(value) {
    return typeof value === 'number' && Number.isFinite(value);
}
function toolIndex(value) {
    return typeof value === 'number' &&
        Number.isSafeInteger(value) &&
        value >= 0 &&
        value <= MAX_TOOL_INDEX
        ? value
        : null;
}
export function createOpenAIStreamReader(options) {
    const calls = new Map();
    let lastIndex = -1;
    let outputChars = 0;
    let malformed = 0;
    let finished = false;
    let inputTokens;
    let outputTokens;
    function callFor(entry) {
        const explicit = toolIndex(entry.index);
        if (entry.index !== undefined && explicit === null)
            return null;
        const id = typeof entry.id === 'string' ? entry.id : '';
        let index;
        if (explicit !== null) {
            index = explicit;
        }
        else if (lastIndex >= 0 && (id === '' || calls.get(lastIndex)?.id === id)) {
            index = lastIndex;
        }
        else {
            index = lastIndex + 1;
        }
        if (index > MAX_TOOL_INDEX)
            return null;
        let call = calls.get(index);
        if (!call) {
            if (calls.size >= MAX_WIRE_TOOL_CALLS)
                return null;
            call = { index, id: '', name: '', args: '' };
            calls.set(index, call);
        }
        lastIndex = index;
        return call;
    }
    function readToolDeltas(value) {
        let parsed = false;
        let added = 0;
        if (!Array.isArray(value))
            return { parsed, added };
        for (const entry of value.slice(0, MAX_WIRE_TOOL_CALLS * 4)) {
            if (!isRecord(entry))
                continue;
            const call = callFor(entry);
            if (!call)
                continue;
            parsed = true;
            if (call.id === '' && typeof entry.id === 'string')
                call.id = entry.id;
            const fn = entry.function;
            if (!isRecord(fn))
                continue;
            if (call.name === '' && typeof fn.name === 'string')
                call.name = fn.name;
            if (typeof fn.arguments === 'string') {
                call.args += fn.arguments;
                added += fn.arguments.length;
            }
        }
        return { parsed, added };
    }
    return {
        get malformed() {
            return malformed;
        },
        push(data) {
            const step = {
                text: '',
                parsed: false,
                done: false,
                failed: false,
                overLimit: false
            };
            const trimmed = data.trim();
            if (trimmed === '')
                return step;
            if (trimmed === '[DONE]') {
                step.done = true;
                return step;
            }
            let chunk;
            try {
                chunk = JSON.parse(data);
            }
            catch {
                malformed += 1;
                return step;
            }
            if (!isRecord(chunk)) {
                malformed += 1;
                return step;
            }
            if (chunk.error !== undefined && chunk.error !== null) {
                step.failed = true;
                return step;
            }
            const choices = chunk.choices;
            const choice = Array.isArray(choices) ? choices[0] : undefined;
            if (isRecord(choice)) {
                const delta = choice.delta;
                if (isRecord(delta)) {
                    if (typeof delta.content === 'string' && delta.content !== '') {
                        step.text = delta.content;
                        step.parsed = true;
                        outputChars += delta.content.length;
                    }
                    if (options.withTools) {
                        const tools = readToolDeltas(delta.tool_calls);
                        if (tools.parsed)
                            step.parsed = true;
                        outputChars += tools.added;
                    }
                }
                if (typeof choice.finish_reason === 'string')
                    finished = true;
            }
            const usage = chunk.usage;
            if (isRecord(usage)) {
                if (isCount(usage.prompt_tokens)) {
                    inputTokens = usage.prompt_tokens;
                    step.parsed = true;
                }
                if (isCount(usage.completion_tokens)) {
                    outputTokens = usage.completion_tokens;
                    step.parsed = true;
                }
            }
            if (outputChars > options.maxOutputChars)
                step.overLimit = true;
            return step;
        },
        summary() {
            const toolCalls = [...calls.values()]
                .sort((a, b) => a.index - b.index)
                .filter((call) => call.id !== '' || call.name !== '' || call.args !== '')
                .map((call) => ({ id: call.id, name: call.name, arguments: call.args }));
            return {
                toolCalls,
                ...(inputTokens !== undefined ? { inputTokens } : {}),
                ...(outputTokens !== undefined ? { outputTokens } : {}),
                outputChars,
                malformed,
                finished
            };
        }
    };
}
