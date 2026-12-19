begin;

create table if not exists public.chat_rate_limits (
    limiter text not null,
    key_hash text not null,
    window_start timestamptz not null,
    expires_at timestamptz not null,
    count integer not null,
    constraint chat_rate_limits_pkey primary key (limiter, key_hash),
    constraint chat_rate_limits_limiter_check check (limiter ~ '^[a-z0-9][a-z0-9._:-]{0,63}$'),
    constraint chat_rate_limits_key_hash_check check (key_hash ~ '^[0-9a-f]{64}$'),
    constraint chat_rate_limits_count_check check (count >= 1),
    constraint chat_rate_limits_window_check check (expires_at > window_start)
);

create index if not exists chat_rate_limits_expires_at_idx
    on public.chat_rate_limits (expires_at);

alter table public.chat_rate_limits enable row level security;

revoke all on table public.chat_rate_limits from public;

do $$
declare
    v_role text;
begin
    foreach v_role in array array['anon', 'authenticated', 'service_role'] loop
        if exists (select 1 from pg_catalog.pg_roles where rolname = v_role) then
            execute pg_catalog.format('revoke all on table public.chat_rate_limits from %I', v_role);
        end if;
    end loop;
end
$$;

create or replace function public.consume_rate_limit(
    p_limiter text,
    p_key_hash text,
    p_window_ms bigint,
    p_max integer,
    p_now timestamptz default null
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
    v_now timestamptz := coalesce(p_now, pg_catalog.clock_timestamp());
    v_window interval;
    v_count integer;
    v_expires timestamptz;
begin
    if p_limiter is null
        or p_limiter !~ '^[a-z0-9][a-z0-9._:-]{0,63}$'
        or p_key_hash is null
        or p_key_hash !~ '^[0-9a-f]{64}$'
        or p_window_ms is null
        or p_window_ms < 1
        or p_window_ms > 31536000000
        or p_max is null
        or p_max < 1
        or p_max > 1000000
        or not pg_catalog.isfinite(v_now)
    then
        raise exception 'invalid rate limit arguments' using errcode = '22023';
    end if;

    v_window := pg_catalog.make_interval(secs => p_window_ms::double precision / 1000);

    insert into public.chat_rate_limits as r (limiter, key_hash, window_start, expires_at, count)
    values (p_limiter, p_key_hash, v_now, v_now + v_window, 1)
    on conflict (limiter, key_hash) do update
    set window_start = case when r.expires_at <= v_now then v_now else r.window_start end,
        expires_at = case when r.expires_at <= v_now then v_now + v_window else r.expires_at end,
        count = case when r.expires_at <= v_now then 1 else least(r.count + 1, p_max + 1) end
    returning r.count, r.expires_at into v_count, v_expires;

    return pg_catalog.jsonb_build_object(
        'allowed', v_count <= p_max,
        'remaining', greatest(p_max - v_count, 0),
        'reset_at_ms', pg_catalog.ceil(extract(epoch from v_expires) * 1000)::bigint
    );
end
$$;

create or replace function public.cleanup_rate_limits(
    p_batch integer default 1000,
    p_now timestamptz default null
)
returns integer
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
    v_now timestamptz := coalesce(p_now, pg_catalog.clock_timestamp());
    v_deleted integer;
begin
    if p_batch is null or p_batch < 1 or p_batch > 100000 or not pg_catalog.isfinite(v_now) then
        raise exception 'invalid rate limit arguments' using errcode = '22023';
    end if;

    delete from public.chat_rate_limits as r
    using (
        select d.limiter, d.key_hash
        from public.chat_rate_limits as d
        where d.expires_at <= v_now
        order by d.expires_at
        limit p_batch
        for update skip locked
    ) as doomed
    where r.limiter = doomed.limiter
        and r.key_hash = doomed.key_hash
        and r.expires_at <= v_now;

    get diagnostics v_deleted = row_count;
    return v_deleted;
end
$$;

revoke all on function public.consume_rate_limit(text, text, bigint, integer, timestamptz) from public;
revoke all on function public.cleanup_rate_limits(integer, timestamptz) from public;

do $$
declare
    v_role text;
begin
    foreach v_role in array array['anon', 'authenticated'] loop
        if exists (select 1 from pg_catalog.pg_roles where rolname = v_role) then
            execute pg_catalog.format(
                'revoke all on function public.consume_rate_limit(text, text, bigint, integer, timestamptz) from %I',
                v_role
            );
            execute pg_catalog.format(
                'revoke all on function public.cleanup_rate_limits(integer, timestamptz) from %I',
                v_role
            );
        end if;
    end loop;

    if exists (select 1 from pg_catalog.pg_roles where rolname = 'service_role') then
        grant execute on function public.consume_rate_limit(text, text, bigint, integer, timestamptz)
            to service_role;
        grant execute on function public.cleanup_rate_limits(integer, timestamptz) to service_role;
    end if;
end
$$;

commit;
