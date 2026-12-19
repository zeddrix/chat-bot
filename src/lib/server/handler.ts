/**
 * Chat Handler Factory
 * Creates SvelteKit API route handlers for chat
 */

import type { RequestHandler } from '@sveltejs/kit';
import { json } from '@sveltejs/kit';
import type { ChatHandlerConfig, ChatApiResponse, RequestLocals } from '../types/index.js';
import type { ChatContext, Limiter } from '../core/types.js';
import { createChatPipeline } from '../core/pipeline.js';
import { buildSystemPrompt } from './prompt-builder.js';
import { sendToGroq } from './groq.js';
import { createSupabaseRateLimiter } from './rate-limit.js';

const UNAVAILABLE = 'Support chat is not available at the moment. Please try again later.';
const LEGACY_MESSAGE_CHARS = 1000;

class LegacyGenerationError extends Error {}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Create a SvelteKit POST handler for chat API
 *
 * @param config - Chat handler configuration
 * @returns SvelteKit RequestHandler
 */
export function createChatHandler(config: ChatHandlerConfig): RequestHandler {
	const {
		apiKey,
		knowledgeBase,
		getSupabase,
		rateLimitConfig,
		checkAccess,
		onMessageSent,
		model = 'llama-3.3-70b-versatile',
		temperature = 0.7,
		maxTokens = 500,
		maxHistoryMessages = 10
	} = config;

	const systemPrompt = buildSystemPrompt(knowledgeBase);

	function limiterClient(ctx: ChatContext) {
		if (!getSupabase || !rateLimitConfig || !ctx.userId) return null;
		const supabase = getSupabase(ctx.locals as RequestLocals);
		return supabase ? createSupabaseRateLimiter(supabase, rateLimitConfig) : null;
	}

	const legacyLimiter: Limiter = {
		name: 'legacy-supabase',
		async consume(_key, ctx) {
			const limiter = limiterClient(ctx);
			if (!limiter || !ctx.userId) return { allowed: true };
			const result = await limiter.checkRateLimit(ctx.userId);
			const known = Number.isFinite(result.remainingHour);
			return known
				? { allowed: result.allowed, remaining: result.remainingHour }
				: { allowed: result.allowed };
		}
	};

	const pipeline = createChatPipeline({
		maxMessageChars: LEGACY_MESSAGE_CHARS,
		history: { maxTurns: maxHistoryMessages, maxTurnChars: LEGACY_MESSAGE_CHARS },
		limiters: [legacyLimiter],
		checkAccess: checkAccess
			? async (ctx) =>
					(await checkAccess(ctx.userId, ctx.locals as RequestLocals))
						? { allow: true }
						: { allow: false, reason: 'forbidden' }
			: undefined,
		onEvent: (event) => {
			if (event.kind === 'flagged') console.warn('Prompt injection detected:', event.rule);
			if (event.kind === 'suspicious') console.warn('Suspicious request detected:', event.rule);
		},
		generate: async ({ messages }) => {
			const result = await sendToGroq([{ role: 'system', content: systemPrompt }, ...messages], {
				apiKey,
				model,
				temperature,
				maxTokens
			});
			if (!result.success || !result.message) {
				throw new LegacyGenerationError(result.error ?? 'Something went wrong.');
			}
			return { text: result.message };
		}
	});

	return async ({ request, locals }) => {
		const typedLocals = locals as unknown as RequestLocals;

		if (!apiKey) {
			console.error('Groq API key is not configured');
			return json({ success: false, error: UNAVAILABLE } satisfies ChatApiResponse, {
				status: 503
			});
		}

		let body: unknown;
		try {
			body = await request.json();
		} catch {
			return json({ success: false, error: 'Invalid request body.' } satisfies ChatApiResponse, {
				status: 400
			});
		}
		if (isPlainObject(body) && typeof body.message === 'string') {
			body = { ...body, message: body.message.slice(0, LEGACY_MESSAGE_CHARS) };
		}

		const userId = typedLocals.session?.user?.id ?? null;
		const ctx: ChatContext = { userId, locals: typedLocals };
		const result = await pipeline.handle({ body }, ctx);

		if (result.ok) {
			let remaining = result.remaining;
			const limiter = limiterClient(ctx);
			if (limiter && userId) {
				await limiter.incrementRateLimit(userId);
				if (remaining !== undefined) remaining -= 1;
			}
			if (onMessageSent) onMessageSent(result.userMessage, userId);
			return json({ success: true, message: result.reply, remaining } satisfies ChatApiResponse);
		}

		switch (result.code) {
			case 'INVALID_BODY':
				return json({ success: false, error: 'Invalid request body.' } satisfies ChatApiResponse, {
					status: 400
				});
			case 'INVALID_MESSAGE':
			case 'EMPTY_MESSAGE':
			case 'MESSAGE_TOO_LONG':
				return json(
					{ success: false, error: 'Please enter a message.' } satisfies ChatApiResponse,
					{
						status: 400
					}
				);
			case 'INVALID_HISTORY':
				return json(
					{
						success: false,
						error: 'Invalid conversation history.',
						code: 'INVALID_HISTORY'
					} satisfies ChatApiResponse,
					{ status: 400 }
				);
			case 'ACCESS_DENIED':
				return json(
					{
						success: false,
						error: 'You do not have access to support chat.'
					} satisfies ChatApiResponse,
					{ status: 403 }
				);
			case 'RATE_LIMITED':
				return json(
					{
						success: false,
						error: 'Rate limit exceeded. Please try again later.',
						remaining: 0
					} satisfies ChatApiResponse,
					{ status: 429 }
				);
			case 'FLAGGED':
				return json({
					success: false,
					error: `I can only help with questions about ${knowledgeBase.name}. How can I assist you today?`,
					flagged: true
				} satisfies ChatApiResponse);
			default:
				if (result.stage === 'generate' && result.cause instanceof LegacyGenerationError) {
					return json({
						success: false,
						error: result.cause.message,
						remaining: result.remaining
					} satisfies ChatApiResponse);
				}
				return json({ success: false, error: UNAVAILABLE } satisfies ChatApiResponse, {
					status: 503
				});
		}
	};
}
