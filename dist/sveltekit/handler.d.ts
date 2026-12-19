import type { RequestEvent, RequestHandler } from '@sveltejs/kit';
import type { AccessDenialReason, ChatContext, ChatErrorCode, ChatPipelineConfig, ChatPipelineFailure } from '../core/types.js';
import type { SvelteKitSseOptions } from './sse.js';
export interface SvelteKitChatHandlerConfig extends ChatPipelineConfig {
    getContext?(event: RequestEvent): ChatContext | Promise<ChatContext>;
    errorMessages?: Partial<Record<ChatErrorCode, string>>;
    statusFor?(failure: ChatPipelineFailure): number | undefined;
    sse?: SvelteKitSseOptions;
}
export declare const DEFAULT_CHAT_ERROR_MESSAGES: Record<ChatErrorCode, string>;
export declare function chatErrorStatus(code: ChatErrorCode, reason?: AccessDenialReason | undefined): number;
export declare function createSvelteKitChatHandler(config: SvelteKitChatHandlerConfig): RequestHandler;
