import type { ChatPipeline, ChatPipelineConfig } from './types.js';
export declare const DEFAULT_MAX_MESSAGE_CHARS = 1000;
export declare function createChatPipeline(config: ChatPipelineConfig): ChatPipeline;
