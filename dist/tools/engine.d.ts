import type { ChatContext } from '../core/types.js';
import type { ChatProvider, ProviderRequest, ProviderResult } from '../providers/types.js';
import { type ToolRegistry } from './registry.js';
import type { ToolEvent } from './types.js';
export interface ResolvedToolOptions {
    maxSteps: number;
    maxToolCalls: number;
    maxArgumentChars: number;
    ctx: ChatContext | undefined;
    onEvent: ((event: ToolEvent) => void | Promise<void>) | undefined;
    now: () => number;
}
export declare function resolveToolOptions(options?: unknown): ResolvedToolOptions;
export declare function executeToolLoop(provider: ChatProvider, request: ProviderRequest, registry: ToolRegistry, o: ResolvedToolOptions): Promise<ProviderResult>;
