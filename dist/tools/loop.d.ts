import type { ProviderRequest, ProviderResult, ChatProvider } from '../providers/types.js';
import type { ToolLoopOptions } from './types.js';
export declare function runToolLoop(provider: ChatProvider, request: ProviderRequest, tools: unknown, options?: ToolLoopOptions): Promise<ProviderResult>;
