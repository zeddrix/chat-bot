import type { ChatContext } from '../core/types.js';
import type { ChatProvider } from '../providers/types.js';
import { executeToolLoop, resolveToolOptions } from './engine.js';
import { compileTools } from './registry.js';
import { executeToolStream } from './stream-loop.js';
import type { ChatTool, ToolLoopOptions } from './types.js';

export function withTools(
	provider: ChatProvider,
	tools?: ReadonlyArray<ChatTool>,
	options: ToolLoopOptions = {}
): ChatProvider {
	if (
		typeof provider !== 'object' ||
		provider === null ||
		typeof provider.name !== 'string' ||
		provider.name === '' ||
		typeof provider.generate !== 'function'
	) {
		throw new TypeError('withTools needs a provider with a name and a generate function');
	}
	const resolved = resolveToolOptions(options);
	if (tools === undefined || (Array.isArray(tools) && tools.length === 0)) return provider;
	const registry = compileTools(tools);
	function bind(ctx: ChatContext | undefined): ChatProvider {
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
