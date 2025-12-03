-- Rate Limits Migration for @zeddrix/chat-bot
-- Run this migration in your Supabase project to enable rate limiting

-- Create rate_limits table
CREATE TABLE IF NOT EXISTS rate_limits (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    key TEXT NOT NULL UNIQUE,
    count INTEGER NOT NULL DEFAULT 0,
    window_start TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Create index for fast lookups
CREATE INDEX IF NOT EXISTS idx_rate_limits_key ON rate_limits(key);

-- Create index for cleanup of old entries
CREATE INDEX IF NOT EXISTS idx_rate_limits_window_start ON rate_limits(window_start);

-- RPC function to check rate limit
CREATE OR REPLACE FUNCTION check_rate_limit(
    p_hour_key TEXT,
    p_day_key TEXT,
    p_max_per_hour INTEGER DEFAULT 20,
    p_max_per_day INTEGER DEFAULT 50
)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_hour_count INTEGER := 0;
    v_day_count INTEGER := 0;
    v_hour_start TIMESTAMPTZ;
    v_day_start TIMESTAMPTZ;
    v_now TIMESTAMPTZ := NOW();
BEGIN
    -- Calculate window starts
    v_hour_start := date_trunc('hour', v_now);
    v_day_start := date_trunc('day', v_now);

    -- Get or create hour entry
    SELECT count INTO v_hour_count
    FROM rate_limits
    WHERE key = p_hour_key
      AND window_start >= v_hour_start;

    IF v_hour_count IS NULL THEN
        v_hour_count := 0;
    END IF;

    -- Get or create day entry
    SELECT count INTO v_day_count
    FROM rate_limits
    WHERE key = p_day_key
      AND window_start >= v_day_start;

    IF v_day_count IS NULL THEN
        v_day_count := 0;
    END IF;

    -- Check limits
    IF v_hour_count >= p_max_per_hour THEN
        RETURN json_build_object(
            'allowed', false,
            'remaining_hour', 0,
            'remaining_day', GREATEST(0, p_max_per_day - v_day_count)
        );
    END IF;

    IF v_day_count >= p_max_per_day THEN
        RETURN json_build_object(
            'allowed', false,
            'remaining_hour', GREATEST(0, p_max_per_hour - v_hour_count),
            'remaining_day', 0
        );
    END IF;

    RETURN json_build_object(
        'allowed', true,
        'remaining_hour', p_max_per_hour - v_hour_count,
        'remaining_day', p_max_per_day - v_day_count
    );
END;
$$;

-- RPC function to increment rate limit
CREATE OR REPLACE FUNCTION increment_rate_limit(
    p_hour_key TEXT,
    p_day_key TEXT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_hour_start TIMESTAMPTZ;
    v_day_start TIMESTAMPTZ;
    v_now TIMESTAMPTZ := NOW();
BEGIN
    -- Calculate window starts
    v_hour_start := date_trunc('hour', v_now);
    v_day_start := date_trunc('day', v_now);

    -- Upsert hour entry
    INSERT INTO rate_limits (key, count, window_start, updated_at)
    VALUES (p_hour_key, 1, v_hour_start, v_now)
    ON CONFLICT (key)
    DO UPDATE SET
        count = CASE
            WHEN rate_limits.window_start < v_hour_start THEN 1
            ELSE rate_limits.count + 1
        END,
        window_start = CASE
            WHEN rate_limits.window_start < v_hour_start THEN v_hour_start
            ELSE rate_limits.window_start
        END,
        updated_at = v_now;

    -- Upsert day entry
    INSERT INTO rate_limits (key, count, window_start, updated_at)
    VALUES (p_day_key, 1, v_day_start, v_now)
    ON CONFLICT (key)
    DO UPDATE SET
        count = CASE
            WHEN rate_limits.window_start < v_day_start THEN 1
            ELSE rate_limits.count + 1
        END,
        window_start = CASE
            WHEN rate_limits.window_start < v_day_start THEN v_day_start
            ELSE rate_limits.window_start
        END,
        updated_at = v_now;
END;
$$;

-- Optional: Clean up old entries (run periodically)
CREATE OR REPLACE FUNCTION cleanup_old_rate_limits()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_deleted INTEGER;
BEGIN
    DELETE FROM rate_limits
    WHERE window_start < NOW() - INTERVAL '2 days';

    GET DIAGNOSTICS v_deleted = ROW_COUNT;
    RETURN v_deleted;
END;
$$;

-- Grant necessary permissions (adjust role as needed)
-- GRANT SELECT, INSERT, UPDATE ON rate_limits TO authenticated;
-- GRANT EXECUTE ON FUNCTION check_rate_limit TO authenticated;
-- GRANT EXECUTE ON FUNCTION increment_rate_limit TO authenticated;
