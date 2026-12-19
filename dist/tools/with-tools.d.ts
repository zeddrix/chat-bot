import type { ChatProvider } from '../providers/types.js';
import type { ChatTool, ToolLoopOptions } from './types.js';
export declare function withTools(provider: ChatProvider, tools?: ReadonlyArray<ChatTool>, options?: ToolLoopOptions): ChatProvider;
