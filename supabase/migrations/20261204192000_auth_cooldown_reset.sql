-- Reset the attempt counter after its two-minute lockout expires so that
-- a member can make a fresh set of attempts instead of being immediately
-- locked again by the previous window's exhausted counter.
create or replace function public.zc_auth_rate_limit(
  p_bucket_key text,
  p_action text,
  p_mode text,
  p_max_attempts integer default 5,
  p_window_seconds integer default 600,
  p_lock_seconds integer default 120
)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_row public.zc_auth_rate_limits%rowtype;
  v_now timestamptz := pg_catalog.now();
  v_retry integer := 0;
begin
  if coalesce(
    nullif(pg_catalog.current_setting('request.jwt.claim.role', true), ''),
    (nullif(pg_catalog.current_setting('request.jwt.claims', true), '')::jsonb ->> 'role'),
    ''
  ) <> 'service_role' then
    raise exception 'Service role required';
  end if;

  if p_bucket_key is null or p_bucket_key !~ '^[0-9a-f]{64}$'
     or p_action not in ('login_ip','login_email','signup_ip','signup_email')
     or p_mode not in ('check','fail','attempt','success')
     or p_max_attempts < 1 or p_max_attempts > 100
     or p_window_seconds < 30 or p_window_seconds > 86400
     or p_lock_seconds < 30 or p_lock_seconds > 3600 then
    raise exception 'Invalid rate-limit request';
  end if;

  if p_mode = 'success' then
    delete from public.zc_auth_rate_limits where bucket_key = p_bucket_key;
    return pg_catalog.jsonb_build_object('allowed', true, 'retry_after', 0, 'attempts', 0);
  end if;

  insert into public.zc_auth_rate_limits(bucket_key, action, window_started_at, attempts, blocked_until, updated_at)
  values (p_bucket_key, p_action, v_now, 0, null, v_now)
  on conflict (bucket_key) do nothing;

  select * into v_row
  from public.zc_auth_rate_limits
  where bucket_key = p_bucket_key
  for update;

  if v_row.action <> p_action then
    raise exception 'Rate-limit bucket action mismatch';
  end if;

  if v_row.blocked_until is not null then
    if v_row.blocked_until > v_now then
      v_retry := greatest(1, ceil(extract(epoch from (v_row.blocked_until - v_now)))::integer);
      return pg_catalog.jsonb_build_object('allowed', false, 'retry_after', v_retry, 'attempts', v_row.attempts);
    end if;

    -- The lockout has ended. Start a clean attempt cycle from this point.
    update public.zc_auth_rate_limits
    set window_started_at = v_now, attempts = 0, blocked_until = null, updated_at = v_now
    where bucket_key = p_bucket_key
    returning * into v_row;
  end if;

  if v_row.window_started_at + pg_catalog.make_interval(secs => p_window_seconds) <= v_now then
    update public.zc_auth_rate_limits
    set window_started_at = v_now, attempts = 0, blocked_until = null, updated_at = v_now
    where bucket_key = p_bucket_key
    returning * into v_row;
  end if;

  if p_mode = 'check' then
    return pg_catalog.jsonb_build_object('allowed', true, 'retry_after', 0, 'attempts', v_row.attempts);
  end if;

  update public.zc_auth_rate_limits
  set attempts = attempts + 1,
      blocked_until = case when attempts + 1 >= p_max_attempts
                           then v_now + pg_catalog.make_interval(secs => p_lock_seconds)
                           else null end,
      updated_at = v_now
  where bucket_key = p_bucket_key
  returning * into v_row;

  if v_row.blocked_until is not null and v_row.blocked_until > v_now then
    v_retry := greatest(1, ceil(extract(epoch from (v_row.blocked_until - v_now)))::integer);
    return pg_catalog.jsonb_build_object('allowed', false, 'retry_after', v_retry, 'attempts', v_row.attempts);
  end if;

  if v_row.attempts % 100 = 0 then
    delete from public.zc_auth_rate_limits where updated_at < v_now - interval '2 days';
  end if;

  return pg_catalog.jsonb_build_object('allowed', true, 'retry_after', 0, 'attempts', v_row.attempts);
end;
$function$;

revoke all on function public.zc_auth_rate_limit(text,text,text,integer,integer,integer) from public, anon, authenticated;
grant execute on function public.zc_auth_rate_limit(text,text,text,integer,integer,integer) to service_role;
