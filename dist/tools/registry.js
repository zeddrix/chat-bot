import { codePointLength } from '../grounding/util.js';
import { DEFAULT_TOOL_RESULT_CHARS, DEFAULT_TOOL_TIMEOUT_MS, MAX_TOOL_RESULT_CHARS_CEILING, MAX_TOOL_TIMEOUT_MS } from './constants.js';
import { validateToolSchema } from './schema.js';
export const TOOL_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const MAX_TOOLS = 32;
const MAX_DESCRIPTION_CHARS = 1000;
function deepFreeze(value) {
    if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
        Object.freeze(value);
        for (const entry of Object.values(value))
            deepFreeze(entry);
    }
    return value;
}
export function compileTools(tools) {
    if (!Array.isArray(tools) || tools.length === 0 || tools.length > MAX_TOOLS) {
        throw new TypeError(`tools must be a list of 1 to ${MAX_TOOLS} tools`);
    }
    const compiled = new Map();
    const wire = [];
    for (const entry of tools) {
        if (typeof entry !== 'object' || entry === null)
            throw new TypeError('each tool must be an object');
        const source = entry;
        const { name, description, readOnly, execute, timeoutMs, maxResultChars } = source;
        if (typeof name !== 'string' || !TOOL_NAME.test(name)) {
            throw new TypeError('tool name must start with a letter and use letters, digits, _ or -');
        }
        if (compiled.has(name))
            throw new TypeError('tool names must be unique');
        if (typeof description !== 'string' ||
            description.trim() === '' ||
            codePointLength(description) > MAX_DESCRIPTION_CHARS) {
            throw new TypeError('tool description must be a string of 1 to 1000 characters');
        }
        if (readOnly !== true)
            throw new TypeError('tools must declare readOnly: true');
        if (typeof execute !== 'function')
            throw new TypeError('tool execute must be a function');
        const timeout = timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
        if (typeof timeout !== 'number' ||
            !Number.isFinite(timeout) ||
            timeout <= 0 ||
            timeout > MAX_TOOL_TIMEOUT_MS) {
            throw new TypeError(`tool timeoutMs must be a positive number up to ${MAX_TOOL_TIMEOUT_MS}`);
        }
        const cap = maxResultChars ?? DEFAULT_TOOL_RESULT_CHARS;
        if (!Number.isSafeInteger(cap) || cap < 1 || cap > MAX_TOOL_RESULT_CHARS_CEILING) {
            throw new TypeError(`tool maxResultChars must be an integer from 1 to ${MAX_TOOL_RESULT_CHARS_CEILING}`);
        }
        const schema = validateToolSchema(source.inputSchema);
        compiled.set(name, {
            name,
            schema,
            timeoutMs: timeout,
            maxResultChars: cap,
            run: (args, context) => execute.call(source, args, context)
        });
        wire.push(deepFreeze({ name, description, parameters: schema }));
    }
    return { tools: compiled, wire };
}
