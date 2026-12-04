-- Authentication abuse protection: disposable email screening, persistent
-- rate limits, signup fingerprints, and referral reward eligibility.
create table if not exists public.zc_disposable_email_domains (
  domain text primary key,
  source text not null default 'community-disposable-domain-blocklist',
  added_at timestamptz not null default now(),
  constraint zc_disposable_email_domains_domain_check
    check (domain = lower(btrim(domain)) and domain ~ '^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$')
);
alter table public.zc_disposable_email_domains enable row level security;
revoke all on public.zc_disposable_email_domains from public, anon, authenticated;
grant select on public.zc_disposable_email_domains to service_role;

insert into public.zc_disposable_email_domains(domain) values
('10-minute-mail.com'),('10-minuten-mail.de'),('10min.email'),('10minemail.com'),
('10minutemail.com'),('10minutemail.net'),('10minutemail.org'),('10minutemail.co.uk'),
('10minutemail.de'),('10minutemail.info'),('10minutemail.us'),('10minutemailbox.com'),
('10minutemails.in'),('10minutesmail.com'),('12minutemail.com'),('20minutemail.com'),
('1secmail.com'),('1secmail.net'),('1secmail.org'),('1secmail.site'),('1secmail.xyz'),
('dispostable.com'),('discard.email'),('discardmail.com'),('discardmail.net'),
('dropmail.me'),('dropmail.io'),('emailfake.com'),('emailondeck.com'),
('emailtemporanea.net'),('emailtemporanea.com'),('fakeinbox.com'),('fakemail.net'),
('fakemailgenerator.com'),('getairmail.com'),('getnada.com'),('guerrillamail.com'),
('guerrillamail.net'),('guerrillamail.org'),('guerrillamail.de'),('guerrillamail.info'),
('guerrillamail.biz'),('guerrillamailblock.com'),('grr.la'),('harakirimail.com'),
('harakirimail.de'),('incognitomail.org'),('mailcatch.com'),('maildrop.cc'),
('mailinator.com'),('mailinator.net'),('mailinator.org'),('mailinator2.com'),
('mailinator2.net'),('mailinator3.com'),('mailinator4.com'),('mailinator5.com'),
('mailinator6.com'),('mailinator7.com'),('mailinator8.com'),('mailinator9.com'),
('mailinator10.com'),('mailinator.us'),('mailinator.info'),('mailinator.co.uk'),
('mailinator.pl'),('mailinator.eu'),('mailnesia.com'),('mailtemp.info'),
('mintemail.com'),('mohmal.com'),('mohmal.im'),('mohmal.in'),('mohmal.tech'),
('mytemp.email'),('mytempemail.com'),('nada.email'),('spam4.me'),
('spamfree24.org'),('spamfree24.de'),('spamfree24.eu'),('spamfree24.info'),
('spamfree24.com'),('spamfree24.net'),('temp-mail.org'),('temp-mail.io'),
('temp-mail.com'),('temp-mail.ru'),('temp-mail.blog'),('tempmail.com'),
('tempmail.net'),('tempmailo.com'),('tempmail.plus'),('tempmail.ninja'),
('tempail.com'),('tempemail.com'),('tempemail.net'),('tempinbox.com'),
('tempinbox.xyz'),('temporary-email.net'),('temporary-mail.net'),
('temporaryemail.net'),('temporaryinbox.com'),('throwaway.email'),
('throwawaymail.com'),('throwawaymail.net'),('trashmail.com'),('trashmail.net'),
('trashmail.org'),('trashmail.me'),('trashmail.at'),('trash-mail.com'),
('yopmail.com'),('yopmail.fr'),('cool.fr.nf'),('jetable.fr.nf'),
('nospam.ze.tc'),('mega.zik.dj'),('speed.1s.fr'),('courriel.fr.nf'),
('moncourrier.fr.nf'),('monemail.fr.nf'),('monmail.fr.nf')
on conflict (domain) do nothing;

create table if not exists public.zc_auth_rate_limits (
  bucket_key text primary key,
  action text not null,
  window_started_at timestamptz not null default now(),
  attempts integer not null default 0 check (attempts >= 0),
  blocked_until timestamptz,
  updated_at timestamptz not null default now(),
  constraint zc_auth_rate_limits_key_check check (bucket_key ~ '^[0-9a-f]{64}$')
);
create index if not exists zc_auth_rate_limits_updated_idx
  on public.zc_auth_rate_limits(updated_at);
alter table public.zc_auth_rate_limits enable row level security;
revoke all on public.zc_auth_rate_limits from public, anon, authenticated, service_role;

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

  if v_row.blocked_until is not null and v_row.blocked_until > v_now then
    v_retry := greatest(1, ceil(extract(epoch from (v_row.blocked_until - v_now)))::integer);
    return pg_catalog.jsonb_build_object('allowed', false, 'retry_after', v_retry, 'attempts', v_row.attempts);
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

create table if not exists public.zc_signup_fingerprints (
  user_id uuid primary key references auth.users(id) on delete cascade,
  ip_hash text,
  created_at timestamptz not null default now(),
  constraint zc_signup_fingerprints_ip_hash_check
    check (ip_hash is null or ip_hash ~ '^[0-9a-f]{64}$')
);
create index if not exists zc_signup_fingerprints_ip_created_idx
  on public.zc_signup_fingerprints(ip_hash, created_at desc);
alter table public.zc_signup_fingerprints enable row level security;
revoke all on public.zc_signup_fingerprints from public, anon, authenticated;
grant select, insert on public.zc_signup_fingerprints to service_role;

create or replace function private.zc_reject_disposable_email()
returns trigger
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_domain text;
begin
  if new.email is null or pg_catalog.position('@' in new.email) <= 1 then
    return new;
  end if;
  v_domain := pg_catalog.lower(pg_catalog.btrim(pg_catalog.split_part(new.email, '@', 2)));
  if exists (
    select 1
    from public.zc_disposable_email_domains d
    where v_domain = d.domain
       or v_domain like '%.' || d.domain
  ) then
    raise exception using
      errcode = '22023',
      message = 'Disposable or temporary email addresses are not accepted. Please use a permanent email address.';
  end if;
  return new;
end;
$function$;

drop trigger if exists zc_reject_disposable_email on auth.users;
create trigger zc_reject_disposable_email
before insert or update of email on auth.users
for each row execute function private.zc_reject_disposable_email();

alter table public.referrals
  add column if not exists reward_eligible boolean not null default true,
  add column if not exists reward_block_reason text;

create or replace function public.link_referral(p_code text)
returns uuid
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_referrer uuid;
  v_me uuid := auth.uid();
  v_bonus numeric;
  v_row public.referrals%rowtype;
  v_email_confirmed_at timestamptz;
  v_me_ip text;
  v_referrer_ip text;
  v_reward_eligible boolean := true;
begin
  if v_me is null then raise exception 'Authentication required'; end if;
  if p_code is null or btrim(p_code) = '' then raise exception 'Invalid referral code'; end if;

  select u.email_confirmed_at into v_email_confirmed_at
  from auth.users u
  where u.id = v_me;
  if v_email_confirmed_at is null then
    raise exception 'Verify your email address before linking a referral or receiving referral rewards';
  end if;

  select id into v_referrer from public.profiles
    where upper(referral_code) = upper(btrim(p_code)) limit 1;
  if not found then raise exception 'Referral code not found'; end if;
  if v_referrer = v_me then raise exception 'You cannot refer yourself'; end if;

  select ip_hash into v_me_ip
  from public.zc_signup_fingerprints
  where user_id = v_me;
  select ip_hash into v_referrer_ip
  from public.zc_signup_fingerprints
  where user_id = v_referrer;

  -- Legacy referrers may predate fingerprint collection. In that case, keep
  -- the existing referral flow, but still require the new member's IP record.
  if v_me_ip is null then
    v_reward_eligible := false;
  elsif v_referrer_ip is not null and v_me_ip = v_referrer_ip then
    v_reward_eligible := false;
  end if;

  if v_reward_eligible and exists (
    select 1
    from public.referrals r
    join public.zc_signup_fingerprints f on f.user_id = r.referred_id
    where r.referrer_id = v_referrer
      and f.ip_hash = v_me_ip
      and r.created_at >= pg_catalog.now() - interval '30 days'
  ) then
    v_reward_eligible := false;
  end if;

  insert into public.referrals (referrer_id, referred_id, reward_eligible, reward_block_reason)
  values (
    v_referrer,
    v_me,
    v_reward_eligible,
    case when v_reward_eligible then null else 'duplicate_or_unavailable_signup_network_fingerprint' end
  )
  on conflict (referred_id) do nothing
  returning * into v_row;

  if found and v_reward_eligible then
    select numeric_value into v_bonus
    from public.site_settings
    where setting_key = 'referral_signup_bonus_usd';

    if v_bonus is not null and v_bonus > 0 then
      insert into public.ledger_entries (user_id, amount, entry_type, description, reference_type, reference_id)
      values (v_referrer, v_bonus, 'bonus', 'Referral signup bonus', 'referral_signup', v_me);
      update public.referrals set signup_paid = true where id = v_row.id;
    end if;
  end if;

  return v_referrer;
end;
$function$;

create or replace function public.pay_referral_reward()
returns trigger
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_ref_id uuid;
  v_referrer uuid;
  v_eligible boolean;
  v_pct numeric;
  v_share numeric;
begin
  if new.entry_type <> 'deposit' or new.amount is null or new.amount <= 0 then
    return new;
  end if;

  select r.id, r.referrer_id, coalesce(r.reward_eligible, true)
    into v_ref_id, v_referrer, v_eligible
  from public.referrals r
  where r.referred_id = new.user_id
  limit 1;
  if not found or not coalesce(v_eligible, false) then return new; end if;

  select numeric_value into v_pct from public.site_settings
  where setting_key = 'referral_reward_percent';
  if v_pct is null or v_pct <= 0 then return new; end if;

  v_share := round(new.amount * v_pct / 100.0, 2);
  if v_share <= 0 then return new; end if;

  insert into public.ledger_entries (user_id, amount, entry_type, description, reference_type, reference_id)
  values (v_referrer, v_share, 'bonus',
          'Referral share (' || v_pct || '%) of an invited member deposit',
          'referral_reward', new.user_id);
  insert into public.audit_logs (actor_id, action, entity_type, entity_id, details)
  values (v_referrer, 'referral_deposit_share', 'referral', v_ref_id,
          jsonb_build_object('percent', v_pct, 'amount', v_share, 'referred_id', new.user_id));
  return new;
end;
$function$;

create or replace function private.zc_tap_earn_award_referral_bonus()
returns trigger
language plpgsql
security definer
set search_path to ''
as $function$
declare
 v_bonus integer;
 v_ledger_id uuid;
begin
 if not coalesce(new.reward_eligible, true) then return new; end if;

 select greatest(0,round(coalesce(numeric_value,50)))::integer
   into v_bonus
   from public.site_settings
  where setting_key='tap_earn_bonus_taps_per_referral';
 v_bonus := coalesce(v_bonus,50);
 if v_bonus <= 0 then return new; end if;

 insert into public.tap_earn_accounts(user_id)
 values(new.referrer_id)
 on conflict(user_id) do nothing;

 insert into public.tap_earn_ledger(
   user_id,amount,tap_count,entry_type,description,reference_type,reference_id
 )
 values(
   new.referrer_id,0,v_bonus,'referral_bonus',
   '50 bonus taps for a verified referral','referral',new.id
 )
 on conflict do nothing
 returning id into v_ledger_id;

 if v_ledger_id is not null then
   update public.tap_earn_accounts
      set bonus_taps_available=bonus_taps_available+v_bonus,
          updated_at=now()
    where user_id=new.referrer_id;
 end if;
 return new;
end;
$function$;
