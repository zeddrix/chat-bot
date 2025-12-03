/**
 * Chat Handler Factory
 * Creates SvelteKit API route handlers for chat
 */
import { json } from '@sveltejs/kit';
import { detectPromptInjection, sanitizeMessage } from './security.js';
import { buildSystemPrompt } from './prompt-builder.js';
import { sendToGroq } from './groq.js';
import { createSupabaseRateLimiter } from './rate-limit.js';
/**
 * Create a SvelteKit POST handler for chat API
 *
 * @param config - Chat handler configuration
 * @returns SvelteKit RequestHandler
 */
export function createChatHandler(config) {
    const { apiKey, knowledgeBase, getSupabase, rateLimitConfig, checkAccess, onMessageSent, model = 'llama-3.3-70b-versatile', temperature = 0.7, maxTokens = 500, maxHistoryMessages = 10 } = config;
    // Build system prompt from knowledge base
    const systemPrompt = buildSystemPrompt(knowledgeBase);
    return async ({ request, locals }) => {
        // Cast locals to our RequestLocals type
        const typedLocals = locals;
        // Validate API key
        if (!apiKey) {
            console.error('Groq API key is not configured');
            return json({
                success: false,
                error: 'Support chat is not available at the moment. Please try again later.'
            }, { status: 503 });
        }
        // Get user ID from session
        const session = typedLocals.session;
        const userId = session?.user?.id ?? null;
        // Check access if callback provided
        if (checkAccess) {
            const hasAccess = await checkAccess(userId, typedLocals);
            if (!hasAccess) {
                return json({
                    success: false,
                    error: 'You do not have access to support chat.'
                }, { status: 403 });
            }
        }
        // Rate limiting
        let remaining;
        if (getSupabase && rateLimitConfig && userId) {
            const supabase = getSupabase(typedLocals);
            if (supabase) {
                const rateLimiter = createSupabaseRateLimiter(supabase, rateLimitConfig);
                const rateLimitResult = await rateLimiter.checkRateLimit(userId);
                if (!rateLimitResult.allowed) {
                    return json({
                        success: false,
                        error: rateLimitResult.error ?? 'Rate limit exceeded.',
                        remaining: 0
                    }, { status: 429 });
                }
                remaining = rateLimitResult.remainingHour;
            }
        }
        // Parse request body
        let body;
        try {
            body = await request.json();
        }
        catch {
            return json({
                success: false,
                error: 'Invalid request body.'
            }, { status: 400 });
        }
        const { message: userMessage, history = [] } = body;
        // Validate message
        if (!userMessage || typeof userMessage !== 'string') {
            return json({
                success: false,
                error: 'Please enter a message.'
            }, { status: 400 });
        }
        // Sanitize message
        const sanitizedMessage = sanitizeMessage(userMessage);
        if (!sanitizedMessage) {
            return json({
                success: false,
                error: 'Please enter a message.'
            }, { status: 400 });
        }
        // Check for prompt injection
        const injection = detectPromptInjection(sanitizedMessage);
        if (injection.isInjection) {
            console.warn('Prompt injection detected:', injection.pattern);
            return json({
                success: false,
                error: `I can only help with questions about ${knowledgeBase.name}. How can I assist you today?`,
                flagged: true
            });
        }
        if (injection.isSuspicious) {
            console.warn('Suspicious request detected:', injection.pattern);
            // Don't block, but log for review
        }
        // Build messages array
        const messages = [
            { role: 'system', content: systemPrompt },
            ...history.slice(-maxHistoryMessages),
            { role: 'user', content: sanitizedMessage }
        ];
        // Send to Groq
        const result = await sendToGroq(messages, {
            apiKey,
            model,
            temperature,
            maxTokens
        });
        if (!result.success) {
            return json({
                success: false,
                error: result.error ?? 'Something went wrong.',
                remaining
            });
        }
        // Increment rate limit counter on success
        if (getSupabase && rateLimitConfig && userId) {
            const supabase = getSupabase(typedLocals);
            if (supabase) {
                const rateLimiter = createSupabaseRateLimiter(supabase, rateLimitConfig);
                await rateLimiter.incrementRateLimit(userId);
                if (remaining !== undefined) {
                    remaining = remaining - 1;
                }
            }
        }
        // Call onMessageSent callback if provided
        if (onMessageSent) {
            onMessageSent(sanitizedMessage, userId);
        }
        return json({
            success: true,
            message: result.message,
            remaining
        });
    };
}
