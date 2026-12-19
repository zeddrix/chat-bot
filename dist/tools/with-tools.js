import { executeToolLoop, resolveToolOptions } from './engine.js';
import { compileTools } from './registry.js';
import { executeToolStream } from './stream-loop.js';
export function withTools(provider, tools, options = {}) {
    if (typeof provider !== 'object' ||
        provider === null ||
        typeof provider.name !== 'string' ||
        provider.name === '' ||
        typeof provider.generate !== 'function') {
        throw new TypeError('withTools needs a provider with a name and a generate function');
    }
    const resolved = resolveToolOptions(options);
    if (tools === undefined || (Array.isArray(tools) && tools.length === 0))
        return provider;
    const registry = compileTools(tools);
    function bind(ctx) {
        return {
            name: provider.name,
            generate: (request) => executeToolLoop(provider, request, registry, { ...resolved, ctx }),
            stream: (request) => executeToolStream(provider, request, registry, { ...resolved, ctx })
        };
    }
    return {
        name: provider.name,
        generate: (request) => executeToolLoop(provider, request, registry, resolved),
        stream: (request) => executeToolStream(provider, request, registry, resolved),
        forContext: (ctx) => (typeof ctx === 'object' && ctx !== null ? bind(ctx) : bind(resolved.ctx))
    };
}
