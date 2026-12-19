import { type RunSettings } from './run.js';
import type { ChatContext, ChatPipelineRequest, ChatStreamEvent } from './types.js';
export declare function streamRequest(settings: RunSettings, request: ChatPipelineRequest, ctx: ChatContext): AsyncIterableIterator<ChatStreamEvent>;
