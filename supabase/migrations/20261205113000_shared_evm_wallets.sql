-- Create one shared EVM wallet per user across ETH, ERC20 and BEP20.
-- Previous per-asset counters could assign the same BIP44 child index to
-- different users on different EVM networks. Archive those assignments rather
-- than deleting them so their chains remain monitored while new addresses are used.

update public.user_deposit_addresses
set address_status = 'legacy'
where asset_network_id in ('eth-ethereum', 'usdt-erc20', 'usdt-bep20')
  and address_status = 'active';

-- One authoritative, globally unique EVM child index per user.
create table if not exists private.evm_wallet_allocations (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null unique references auth.users(id) on delete restrict,
  derivation_index bigint not null unique check (derivation_index >= 0),
  derivation_path text not null unique,
  address text unique,
  created_at timestamptz not null default now(),
  check (derivation_path ~ '^m/44''/60''/0''/0/[0-9]+$'),
  check (address is null or address ~* '^0x[0-9a-f]{40}$')
);

alter table private.evm_wallet_allocations enable row level security;
revoke all on table private.evm_wallet_allocations from public, anon, authenticated, service_role;

-- Advance the canonical ETH counter past every old EVM counter and stored index.
-- This ensures no previously issued child key is reused for a new account.
insert into private.wallet_derivation_counters(asset_network_id, next_index)
values ('eth-ethereum', 0)
on conflict (asset_network_id) do nothing;

update private.wallet_derivation_counters canonical
set next_index = greatest(
  canonical.next_index,
  coalesce((
    select max(c.next_index)
    from private.wallet_derivation_counters c
    where c.asset_network_id in ('eth-ethereum', 'usdt-erc20', 'usdt-bep20')
  ), 0),
  coalesce((
    select max(a.derivation_index) + 1
    from public.user_deposit_addresses a
    where a.asset_network_id in ('eth-ethereum', 'usdt-erc20', 'usdt-bep20')
  ), 0)
)
where canonical.asset_network_id = 'eth-ethereum';

-- Do not allow the old per-asset allocator to create independent EVM or TRON keys.
create or replace function private.reserve_wallet_derivation_index(p_asset_network_id text)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_index bigint;
begin
  if p_asset_network_id in (
    'trx-tron', 'usdt-trc20',
    'eth-ethereum', 'usdt-erc20', 'usdt-bep20'
  ) then
    raise exception 'This network must use its shared per-user wallet allocator';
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

create or replace function private.reserve_evm_wallet_for_user(p_user_id uuid)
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
    pg_catalog.hashtextextended('zc_evm_wallet:' || p_user_id::text, 0)
  );

  if not exists (
    select 1 from private.evm_wallet_allocations a where a.user_id = p_user_id
  ) then
    update private.wallet_derivation_counters c
       set next_index = c.next_index + 1
     where c.asset_network_id = 'eth-ethereum'
     returning c.next_index - 1 into v_index;

    if v_index is null then
      raise exception 'Canonical EVM derivation counter is missing';
    end if;

    v_path := pg_catalog.format('m/44''/60''/0''/0/%s', v_index);
    insert into private.evm_wallet_allocations(user_id, derivation_index, derivation_path)
    values (p_user_id, v_index, v_path);
  end if;

  return query
  select a.id, a.derivation_index, a.derivation_path, a.address
  from private.evm_wallet_allocations a
  where a.user_id = p_user_id;
end;
$$;
revoke all on function private.reserve_evm_wallet_for_user(uuid) from public, anon, authenticated, service_role;

create or replace function private.complete_evm_wallet_for_user(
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
  if p_address is null or p_address !~* '^0x[0-9a-f]{40}$' then
    raise exception 'Invalid EVM address';
  end if;

  update private.evm_wallet_allocations a
     set address = p_address
   where a.user_id = p_user_id
     and a.derivation_index = p_derivation_index
     and (a.address is null or a.address = p_address)
  returning a.address into v_address;

  if v_address is null then
    raise exception 'EVM wallet allocation mismatch; no wallet was changed';
  end if;
  return v_address;
end;
$$;
revoke all on function private.complete_evm_wallet_for_user(uuid, bigint, text) from public, anon, authenticated, service_role;

create or replace function private.materialize_evm_wallet_for_user(p_user_id uuid)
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
  v_wallet private.evm_wallet_allocations%rowtype;
  v_network record;
  v_existing public.user_deposit_addresses%rowtype;
begin
  select a.* into v_wallet
  from private.evm_wallet_allocations a
  where a.user_id = p_user_id
  for update;

  if not found or v_wallet.address is null then
    raise exception 'EVM wallet must be reserved and derived before activation';
  end if;

  -- Keep any old inconsistent assignments as legacy monitoring-only addresses.
  update public.user_deposit_addresses a
     set address_status = 'legacy'
   where a.user_id = p_user_id
     and a.asset_network_id in ('eth-ethereum', 'usdt-erc20', 'usdt-bep20')
     and a.address_status = 'active'
     and (
       a.address <> v_wallet.address
       or a.derivation_index <> v_wallet.derivation_index
       or a.derivation_path <> v_wallet.derivation_path
     );

  for v_network in
    select x.id, x.asset_code, x.network_code
    from (values
      ('eth-ethereum'::text, 'ETH'::text, 'ETHEREUM'::text),
      ('usdt-erc20'::text, 'USDT'::text, 'ERC20'::text),
      ('usdt-bep20'::text, 'USDT'::text, 'BEP20'::text)
    ) as x(id, asset_code, network_code)
    join public.crypto_asset_networks c
      on c.id = x.id
     and c.asset_code = x.asset_code
     and c.network_code = x.network_code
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
        raise exception 'An inconsistent active EVM wallet already exists for this user';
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

  if (select count(*) from public.user_deposit_addresses a
      where a.user_id = p_user_id
        and a.asset_network_id in ('eth-ethereum', 'usdt-erc20', 'usdt-bep20')
        and a.address_status = 'active') <> 3 then
    raise exception 'All three shared EVM wallet records must be active';
  end if;

  return query
  select a.id, a.asset_network_id, a.asset_code, a.network_code,
         a.address, a.derivation_index, a.derivation_path
  from public.user_deposit_addresses a
  where a.user_id = p_user_id
    and a.asset_network_id in ('eth-ethereum', 'usdt-erc20', 'usdt-bep20')
    and a.address_status = 'active'
  order by a.asset_network_id;
end;
$$;
revoke all on function private.materialize_evm_wallet_for_user(uuid) from public, anon, authenticated, service_role;

-- Service-role-only public RPC wrappers for the Edge Function.
create or replace function public.reserve_evm_wallet_for_user(p_user_id uuid)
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
  select * from private.reserve_evm_wallet_for_user(p_user_id);
$$;
revoke all on function public.reserve_evm_wallet_for_user(uuid) from public, anon, authenticated;
grant execute on function public.reserve_evm_wallet_for_user(uuid) to service_role;

create or replace function public.complete_evm_wallet_for_user(
  p_user_id uuid,
  p_derivation_index bigint,
  p_address text
)
returns text
language sql
security definer
set search_path = ''
as $$
  select private.complete_evm_wallet_for_user(p_user_id, p_derivation_index, p_address);
$$;
revoke all on function public.complete_evm_wallet_for_user(uuid, bigint, text) from public, anon, authenticated;
grant execute on function public.complete_evm_wallet_for_user(uuid, bigint, text) to service_role;

create or replace function public.materialize_evm_wallet_for_user(p_user_id uuid)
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
  select * from private.materialize_evm_wallet_for_user(p_user_id);
$$;
revoke all on function public.materialize_evm_wallet_for_user(uuid) from public, anon, authenticated;
grant execute on function public.materialize_evm_wallet_for_user(uuid) to service_role;
