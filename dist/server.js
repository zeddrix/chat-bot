/**
 * @zeddrix/chat-bot/server
 * Server-side exports for API route handlers
 *
 * Import from '@zeddrix/chat-bot/server' in your +server.ts files
 */
// Handler factory
export { createChatHandler } from './server/handler.js';
// Rate limiting
export { createSupabaseRateLimiter } from './server/rate-limit.js';
// Security utilities
export { detectPromptInjection, sanitizeMessage } from './server/security.js';
// Prompt builder
export { buildSystemPrompt } from './server/prompt-builder.js';
export * from './core/index.js';
export * from './providers/index.js';
export * from './retrieval/index.js';
export { withAnswerCacheStream } from './retrieval/stream-cache.js';
export { withFaqShortCircuitStream } from './retrieval/stream-faq.js';
export * from './grounding/index.js';
export { createGroundedGenerateStream } from './grounding/generate-stream.js';
export { createGroundedStreamHoldBack } from './grounding/hold-back.js';
export * from './tools/index.js';
export * from './limiters/index.js';
export { createSvelteKitChatHandler, chatErrorStatus, DEFAULT_CHAT_ERROR_MESSAGES } from './sveltekit/index.js';
