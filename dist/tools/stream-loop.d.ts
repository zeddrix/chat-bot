import type { ChatProvider, ProviderRequest, ProviderStreamEvent } from '../providers/types.js';
import { type ResolvedToolOptions } from './engine.js';
import type { ToolRegistry } from './registry.js';
export declare function executeToolStream(provider: ChatProvider, request: ProviderRequest, registry: ToolRegistry, o: ResolvedToolOptions): AsyncGenerator<ProviderStreamEvent, void, undefined>;
