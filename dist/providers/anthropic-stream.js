import { MAX_WIRE_TOOL_CALLS } from './tool-wire.js';
const MAX_BLOCK_INDEX = 1023;
const MAX_CATEGORY_CHARS = 64;
const ERROR_TYPES = new Set([
    'overloaded_error',
    'rate_limit_error',
    'authentication_error',
    'permission_error',
    'invalid_request_error',
    'api_error'
]);
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function isCount(value) {
    return typeof value === 'number' && Number.isFinite(value);
}
function blockIndex(value) {
    return typeof value === 'number' &&
        Number.isSafeInteger(value) &&
        value >= 0 &&
        value <= MAX_BLOCK_INDEX
        ? value
        : null;
}
export function createAnthropicStreamReader(options) {
    const calls = new Map();
    let outputChars = 0;
    let malformed = 0;
    let stopped = false;
    let finished = false;
    let inputTokens;
    let outputTokens;
    let model;
    let stopReason;
    let refusalCategory;
    function readUsage(value) {
        if (!isRecord(value))
            return false;
        let seen = false;
        if (isCount(value.input_tokens)) {
            inputTokens = value.input_tokens;
            seen = true;
        }
        if (isCount(value.output_tokens)) {
            outputTokens = value.output_tokens;
            seen = true;
        }
        return seen;
    }
    return {
        get malformed() {
            return malformed;
        },
        push(event) {
            const step = {
                text: '',
                parsed: false,
                done: false,
                failed: false,
                overLimit: false
            };
            if (!isRecord(event) || typeof event.type !== 'string') {
                malformed += 1;
                return step;
            }
            switch (event.type) {
                case 'message_start': {
                    const message = event.message;
                    if (isRecord(message)) {
                        if (typeof message.model === 'string' && message.model !== '')
                            model = message.model;
                        readUsage(message.usage);
                    }
                    break;
                }
                case 'content_block_start': {
                    const block = event.content_block;
                    if (!isRecord(block))
                        break;
                    if (block.type === 'text' && typeof block.text === 'string' && block.text !== '') {
                        step.text = block.text;
                        step.parsed = true;
                        outputChars += block.text.length;
                    }
                    else if (block.type === 'tool_use' && options.withTools) {
                        const index = blockIndex(event.index);
                        if (index === null)
                            break;
                        if (!calls.has(index)) {
                            if (calls.size >= MAX_WIRE_TOOL_CALLS)
                                break;
                            calls.set(index, {
                                index,
                                id: typeof block.id === 'string' ? block.id : '',
                                name: typeof block.name === 'string' ? block.name : '',
                                args: ''
                            });
                        }
                        step.parsed = true;
                    }
                    break;
                }
                case 'content_block_delta': {
                    const delta = event.delta;
                    if (!isRecord(delta))
                        break;
                    if (delta.type === 'text_delta') {
                        if (typeof delta.text === 'string' && delta.text !== '') {
                            step.text = delta.text;
                            step.parsed = true;
                            outputChars += delta.text.length;
                        }
                    }
                    else if (delta.type === 'input_json_delta' && options.withTools) {
                        const index = blockIndex(event.index);
                        const call = index === null ? undefined : calls.get(index);
                        if (call && typeof delta.partial_json === 'string') {
                            call.args += delta.partial_json;
                            outputChars += delta.partial_json.length;
                            step.parsed = true;
                        }
                    }
                    break;
                }
                case 'message_delta': {
                    const delta = event.delta;
                    if (isRecord(delta)) {
                        if (typeof delta.stop_reason === 'string') {
                            stopReason = delta.stop_reason;
                            finished = true;
                        }
                        const details = delta.stop_details;
                        if (isRecord(details) &&
                            typeof details.category === 'string' &&
                            details.category.length <= MAX_CATEGORY_CHARS) {
                            refusalCategory = details.category;
                        }
                    }
                    if (readUsage(event.usage))
                        step.parsed = true;
                    break;
                }
                case 'message_stop':
                    stopped = true;
                    finished = true;
                    step.done = true;
                    break;
                case 'error': {
                    step.failed = true;
                    const failure = event.error;
                    const kind = isRecord(failure) ? failure.type : undefined;
                    step.errorType = typeof kind === 'string' && ERROR_TYPES.has(kind) ? kind : 'unknown';
                    break;
                }
                default:
                    break;
            }
            if (outputChars > options.maxOutputChars)
                step.overLimit = true;
            return step;
        },
        summary() {
            const toolCalls = [...calls.values()]
                .sort((a, b) => a.index - b.index)
                .map((call) => ({
                id: call.id,
                name: call.name,
                arguments: call.args.trim() === '' ? '{}' : call.args
            }));
            return {
                toolCalls,
                ...(inputTokens !== undefined ? { inputTokens } : {}),
                ...(outputTokens !== undefined ? { outputTokens } : {}),
                ...(model !== undefined ? { model } : {}),
                ...(stopReason !== undefined ? { stopReason } : {}),
                ...(refusalCategory !== undefined ? { refusalCategory } : {}),
                stopped,
                finished,
                outputChars,
                malformed
            };
        }
    };
}
