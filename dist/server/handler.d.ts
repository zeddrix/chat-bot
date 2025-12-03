/**
 * Chat Handler Factory
 * Creates SvelteKit API route handlers for chat
 */
import type { RequestHandler } from '@sveltejs/kit';
import type { ChatHandlerConfig } from '../types/index.js';
/**
 * Create a SvelteKit POST handler for chat API
 *
 * @param config - Chat handler configuration
 * @returns SvelteKit RequestHandler
 */
export declare function createChatHandler(config: ChatHandlerConfig): RequestHandler;
