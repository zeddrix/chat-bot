/**
 * @zeddrix/chat-bot/server
 * Server-side exports for API route handlers
 *
 * Import from '@zeddrix/chat-bot/server' in your +server.ts files
 */
export { createChatHandler } from './server/handler.js';
export { createSupabaseRateLimiter } from './server/rate-limit.js';
export { detectPromptInjection, sanitizeMessage } from './server/security.js';
export { buildSystemPrompt } from './server/prompt-builder.js';
export type { ChatHandlerConfig, RequestLocals, RateLimitConfig, RateLimitResult, InjectionDetectionResult, KnowledgeBase, KnowledgeBaseLink, KnowledgeFaqItem } from './types/index.js';
