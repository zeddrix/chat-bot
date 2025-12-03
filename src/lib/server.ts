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

// Types
export type {
	// Handler config
	ChatHandlerConfig,
	RequestLocals,
	// Rate limiting
	RateLimitConfig,
	RateLimitResult,
	// Security
	InjectionDetectionResult,
	// Knowledge Base
	KnowledgeBase,
	KnowledgeBaseLink,
	KnowledgeFaqItem
} from './types/index.js';
