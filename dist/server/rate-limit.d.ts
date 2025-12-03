/**
 * Supabase Rate Limiter
 * Rate limiting using Supabase for persistence
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import type { RateLimitConfig, RateLimitResult } from '../types/index.js';
/**
 * Create a Supabase-based rate limiter
 *
 * @param supabase - Supabase client instance
 * @param config - Rate limit configuration
 * @returns Rate limiter functions
 */
export declare function createSupabaseRateLimiter(supabase: SupabaseClient, config?: RateLimitConfig): {
    checkRateLimit: (userId: string) => Promise<RateLimitResult>;
    incrementRateLimit: (userId: string) => Promise<void>;
    config: Required<RateLimitConfig>;
};
