/**
 * Supabase Rate Limiter
 * Rate limiting using Supabase for persistence
 */
/**
 * Default rate limit configuration
 */
const DEFAULT_CONFIG = {
    maxPerHour: 20,
    maxPerDay: 50,
    keyPrefix: 'chat'
};
/**
 * Create a Supabase-based rate limiter
 *
 * @param supabase - Supabase client instance
 * @param config - Rate limit configuration
 * @returns Rate limiter functions
 */
export function createSupabaseRateLimiter(supabase, config = {}) {
    const mergedConfig = { ...DEFAULT_CONFIG, ...config };
    /**
     * Check if a user is rate limited
     *
     * @param userId - User ID to check
     * @returns Rate limit result
     */
    async function checkRateLimit(userId) {
        const hourKey = `${mergedConfig.keyPrefix}:hour:${userId}`;
        const dayKey = `${mergedConfig.keyPrefix}:day:${userId}`;
        try {
            // Call the rate limit check RPC function
            const { data, error } = await supabase.rpc('check_rate_limit', {
                p_hour_key: hourKey,
                p_day_key: dayKey,
                p_max_per_hour: mergedConfig.maxPerHour,
                p_max_per_day: mergedConfig.maxPerDay
            });
            if (error) {
                console.error('Rate limit check error:', error);
                // On error, allow the request but log it
                return {
                    allowed: true,
                    remainingHour: mergedConfig.maxPerHour,
                    remainingDay: mergedConfig.maxPerDay
                };
            }
            return {
                allowed: data.allowed,
                remainingHour: data.remaining_hour,
                remainingDay: data.remaining_day,
                error: data.allowed ? undefined : 'Rate limit exceeded. Please try again later.'
            };
        }
        catch (error) {
            console.error('Rate limit check error:', error);
            // On error, allow the request
            return {
                allowed: true,
                remainingHour: mergedConfig.maxPerHour,
                remainingDay: mergedConfig.maxPerDay
            };
        }
    }
    /**
     * Increment rate limit counters for a user
     *
     * @param userId - User ID to increment
     */
    async function incrementRateLimit(userId) {
        const hourKey = `${mergedConfig.keyPrefix}:hour:${userId}`;
        const dayKey = `${mergedConfig.keyPrefix}:day:${userId}`;
        try {
            await supabase.rpc('increment_rate_limit', {
                p_hour_key: hourKey,
                p_day_key: dayKey
            });
        }
        catch (error) {
            console.error('Rate limit increment error:', error);
            // Non-blocking - continue even if increment fails
        }
    }
    return {
        checkRateLimit,
        incrementRateLimit,
        config: mergedConfig
    };
}
