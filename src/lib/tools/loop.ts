import type { ProviderRequest, ProviderResult, ChatProvider } from '../providers/types.js';
import { executeToolLoop, resolveToolOptions } from './engine.js';
import { compileTools } from './registry.js';
import type { ToolLoopOptions } from './types.js';

export function runToolLoop(
	provider: ChatProvider,
	request: ProviderRequest,
	tools: unknown,
	options: ToolLoopOptions = {}
): Promise<ProviderResult> {
	const resolved = resolveToolOptions(options);
	return executeToolLoop(provider, request, compileTools(tools), resolved);
}
