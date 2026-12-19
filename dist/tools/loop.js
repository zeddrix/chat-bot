import { executeToolLoop, resolveToolOptions } from './engine.js';
import { compileTools } from './registry.js';
export function runToolLoop(provider, request, tools, options = {}) {
    const resolved = resolveToolOptions(options);
    return executeToolLoop(provider, request, compileTools(tools), resolved);
}
