-- Repair TRON wallet allocation.
-- Preserve every existing address as a monitored legacy address. New active TRX
-- and USDT-TRC20 rows for one user are materialized from one shared allocation.
-- The allocation index is globally unique across users and never reuses a legacy index.

alter table public.user_deposit_addresses
  drop constraint if exists user_deposit_addresses_address_status_check;
alter table public.user_deposit_addresses
  add constraint user_deposit_addresses_address_status_check
  check (address_status = any (array['active'::text, 'disabled'::text, 'legacy'::text]));

-- Archive, do not delete, all old TRON assignments. They remain monitored below.
update public.user_deposit_addresses
set address_status = 'legacy'
where asset_network_id in ('trx-tron', 'usdt-trc20')
  and address_status = 'active';

-- Permit one legacy row plus one replacement active row per asset/network/user.
alter table public.user_deposit_addresses
  drop constraint if exists user_deposit_addresses_user_id_asset_network_id_key;

create unique index if not exists user_deposit_addresses_one_active_per_user_network
  on public.user_deposit_addresses (user_id, asset_network_id)
  where address_status = 'active';

-- One private, authoritative allocation per user; its index is unique globally.
create table if not exists private.tron_wallet_allocations (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null unique references auth.users(id) on delete restrict,
  derivation_index bigint not null unique check (derivation_index >= 0),
  derivation_path text not null unique,
  address text unique,
  created_at timestamptz not null default now(),
  check (derivation_path ~ '^m/44''/195''/0''/0/[0-9]+$'),
  check (address is null or address ~ '^T[1-9A-HJ-NP-Za-km-z]{33}$')
);

alter table private.tron_wallet_allocations enable row level security;
revoke all on table private.tron_wallet_allocations from public, anon, authenticated, service_role;

-- The existing two counters were independent. Advance the canonical TRON counter
-- past BOTH counters and every historical derivation index before using it.
update private.wallet_derivation_counters canonical
set next_index = greatest(
  canonical.next_index,
  coalesce((select max(c.next_index) from private.wallet_derivation_counters c
            where c.asset_network_id in ('trx-tron', 'usdt-trc20')), 0),
  coalesce((select max(a.derivation_index) + 1 from public.user_deposit_addresses a
            where a.asset_network_id in ('trx-tron', 'usdt-trc20')), 0)
)
where canonical.asset_network_id = 'trx-tron';

-- Prevent any old caller from using the unsafe per-asset TRON index counters.
create or replace function private.reserve_wallet_derivation_index(p_asset_network_id text)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_index bigint;
begin
  if p_asset_network_id in ('trx-tron', 'usdt-trc20') then
    raise exception 'TRON wallets must use the per-user shared wallet allocator';
  end if;
  if not exists (
    select 1 from public.crypto_asset_networks
    where id = p_asset_network_id
  ) then
    raise exception 'Unsupported asset/network';
  end if;
  insert into private.wallet_derivation_counters(asset_network_id, next_index)
  values (p_asset_network_id, 0)
  on conflict (asset_network_id) do nothing;
  update private.wallet_derivation_counters
    set next_index = next_index + 1
    where asset_network_id = p_asset_network_id
    returning next_index - 1 into v_index;
  return v_index;
end;
$$;
revoke all on function private.reserve_wallet_derivation_index(text) from public, anon, authenticated;
grant execute on function private.reserve_wallet_derivation_index(text) to service_role;

create or replace function private.reserve_tron_wallet_for_user(p_user_id uuid)
returns table (
  allocation_id uuid,
  derivation_index bigint,
  derivation_path text,
  address text
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_index bigint;
  v_path text;
begin
  if p_user_id is null or not exists (select 1 from auth.users u where u.id = p_user_id) then
    raise exception 'Valid user is required';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('zc_tron_wallet:' || p_user_id::text, 0)
  );

  if not exists (
    select 1 from private.tron_wallet_allocations a where a.user_id = p_user_id
  ) then
    update private.wallet_derivation_counters c
       set next_index = c.next_index + 1
     where c.asset_network_id = 'trx-tron'
     returning c.next_index - 1 into v_index;

    if v_index is null then
      raise exception 'Canonical TRON derivation counter is missing';
    end if;

    v_path := pg_catalog.format('m/44''/195''/0''/0/%s', v_index);
    insert into private.tron_wallet_allocations(user_id, derivation_index, derivation_path)
    values (p_user_id, v_index, v_path);
  end if;

  return query
  select a.id, a.derivation_index, a.derivation_path, a.address
  from private.tron_wallet_allocations a
  where a.user_id = p_user_id;
end;
$$;
revoke all on function private.reserve_tron_wallet_for_user(uuid) from public, anon, authenticated, service_role;

create or replace function private.complete_tron_wallet_for_user(
  p_user_id uuid,
  p_derivation_index bigint,
  p_address text
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_address text;
begin
  if p_address is null or p_address !~ '^T[1-9A-HJ-NP-Za-km-z]{33}$' then
    raise exception 'Invalid TRON mainnet address';
  end if;

  update private.tron_wallet_allocations a
     set address = p_address
   where a.user_id = p_user_id
     and a.derivation_index = p_derivation_index
     and (a.address is null or a.address = p_address)
  returning a.address into v_address;

  if v_address is null then
    raise exception 'TRON wallet allocation mismatch; no wallet was changed';
  end if;
  return v_address;
end;
$$;
revoke all on function private.complete_tron_wallet_for_user(uuid, bigint, text) from public, anon, authenticated, service_role;

create or replace function private.materialize_tron_wallet_for_user(p_user_id uuid)
returns table (
  id uuid,
  asset_network_id text,
  asset_code text,
  network_code text,
  address text,
  derivation_index bigint,
  derivation_path text
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_wallet private.tron_wallet_allocations%rowtype;
  v_network record;
  v_existing public.user_deposit_addresses%rowtype;
begin
  select a.* into v_wallet
  from private.tron_wallet_allocations a
  where a.user_id = p_user_id
  for update;

  if not found or v_wallet.address is null then
    raise exception 'TRON wallet must be reserved and derived before activation';
  end if;

  for v_network in
    select x.id, x.asset_code, x.network_code
    from (values
      ('usdt-trc20'::text, 'USDT'::text, 'TRC20'::text),
      ('trx-tron'::text, 'TRX'::text, 'TRON'::text)
    ) as x(id, asset_code, network_code)
  loop
    select a.* into v_existing
    from public.user_deposit_addresses a
    where a.user_id = p_user_id
      and a.asset_network_id = v_network.id
      and a.address_status = 'active'
    for update;

    if found then
      if v_existing.address <> v_wallet.address
         or v_existing.derivation_index <> v_wallet.derivation_index
         or v_existing.derivation_path <> v_wallet.derivation_path
         or v_existing.asset_code <> v_network.asset_code
         or v_existing.network_code <> v_network.network_code then
        raise exception 'An inconsistent active TRON wallet already exists for this user';
      end if;
    else
      insert into public.user_deposit_addresses (
        user_id, asset_network_id, asset_code, network_code, address,
        derivation_index, derivation_path, address_status
      ) values (
        p_user_id, v_network.id, v_network.asset_code, v_network.network_code,
        v_wallet.address, v_wallet.derivation_index, v_wallet.derivation_path, 'active'
      );
    end if;
  end loop;

  return query
  select a.id, a.asset_network_id, a.asset_code, a.network_code,
         a.address, a.derivation_index, a.derivation_path
  from public.user_deposit_addresses a
  where a.user_id = p_user_id
    and a.asset_network_id in ('usdt-trc20', 'trx-tron')
    and a.address_status = 'active'
  order by a.asset_network_id;
end;
$$;
revoke all on function private.materialize_tron_wallet_for_user(uuid) from public, anon, authenticated, service_role;

-- Narrow public RPC wrappers: callable only by the Edge Function service role.
create or replace function public.reserve_tron_wallet_for_user(p_user_id uuid)
returns table (
  allocation_id uuid,
  derivation_index bigint,
  derivation_path text,
  address text
)
language sql
security definer
set search_path = ''
as $$
  select * from private.reserve_tron_wallet_for_user(p_user_id);
$$;
revoke all on function public.reserve_tron_wallet_for_user(uuid) from public, anon, authenticated;
grant execute on function public.reserve_tron_wallet_for_user(uuid) to service_role;

create or replace function public.complete_tron_wallet_for_user(
  p_user_id uuid,
  p_derivation_index bigint,
  p_address text
)
returns text
language sql
security definer
set search_path = ''
as $$
  select private.complete_tron_wallet_for_user(p_user_id, p_derivation_index, p_address);
$$;
revoke all on function public.complete_tron_wallet_for_user(uuid, bigint, text) from public, anon, authenticated;
grant execute on function public.complete_tron_wallet_for_user(uuid, bigint, text) to service_role;

create or replace function public.materialize_tron_wallet_for_user(p_user_id uuid)
returns table (
  id uuid,
  asset_network_id text,
  asset_code text,
  network_code text,
  address text,
  derivation_index bigint,
  derivation_path text
)
language sql
security definer
set search_path = ''
as $$
  select * from private.materialize_tron_wallet_for_user(p_user_id);
$$;
revoke all on function public.materialize_tron_wallet_for_user(uuid) from public, anon, authenticated;
grant execute on function public.materialize_tron_wallet_for_user(uuid) to service_role;

-- Keep scanning existing legacy deposit addresses as well as new active ones.
create or replace function public.next_zc_deposit_monitor_batch(p_limit integer default 6)
returns setof public.user_deposit_addresses
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_total integer;
  v_offset integer;
  v_limit integer := greatest(1, least(coalesce(p_limit, 6), 50));
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('zc_deposit_monitor_batch', 0));
  insert into private.zc_deposit_monitor_state (id, next_offset)
  values (1, 0)
  on conflict (id) do nothing;

  select count(*)::integer into v_total
  from public.user_deposit_addresses
  where address_status in ('active', 'legacy');

  if v_total <= 0 then
    return;
  end if;

  select next_offset into v_offset
  from private.zc_deposit_monitor_state
  where id = 1
  for update;

  v_offset := coalesce(v_offset, 0) % v_total;

  update private.zc_deposit_monitor_state
  set next_offset = (v_offset + v_limit) % v_total,
      updated_at = pg_catalog.now()
  where id = 1;

  return query
  with ranked as (
    select
      a.*,
      pg_catalog.row_number() over (order by a.created_at, a.id)::integer as rn
    from public.user_deposit_addresses as a
    where a.address_status in ('active', 'legacy')
  )
  select
    r.id, r.user_id, r.asset_network_id, r.asset_code, r.network_code,
    r.address, r.derivation_index, r.derivation_path, r.address_status, r.created_at
  from ranked as r
  where ((r.rn - 1 - v_offset + v_total) % v_total) < v_limit
  order by ((r.rn - 1 - v_offset + v_total) % v_total);
end;
$function$;

revoke all on function public.next_zc_deposit_monitor_batch(integer) from public, anon, authenticated;
grant execute on function public.next_zc_deposit_monitor_batch(integer) to service_role;

-- Keep the networks closed until the updated deposit generator and monitor are live
-- and the new wallet rows have passed verification.
update public.crypto_asset_networks
set is_enabled = false
where id in ('trx-tron', 'usdt-trc20');
