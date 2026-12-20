import { createClient } from '@supabase/supabase-js';
import { CHAT_LIMITER_SECRET, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_URL } from '$env/static/private';
import { createMemoryLimiter, createSupabaseLimiter } from '@zeddrix/chat-bot/limiters';
import type { Limiter } from '@zeddrix/chat-bot/core';

const client = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

const perMinute = createMemoryLimiter({ name: 'chat-minute', limit: 6, windowMs: 60_000 });

const perDay = createSupabaseLimiter({
	name: 'chat-day',
	limit: 50,
	windowMs: 24 * 60 * 60_000,
	client,
	secret: CHAT_LIMITER_SECRET,
	failure: 'closed',
	onError: ({ limiter, category }) => {
		console.warn('limiter unavailable', limiter, category);
	}
});

export const limiters: Limiter[] = [perMinute, perDay];

export function cleanupExpiredRows(): Promise<number> {
	return perDay.cleanup(1000);
}
