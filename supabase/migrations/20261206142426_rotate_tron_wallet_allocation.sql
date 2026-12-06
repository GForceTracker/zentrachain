-- Rotate a TRON wallet allocation only when the stored address is the known
-- historical 65-byte-public-key derivation bug. All old receiving rows remain
-- as legacy records and continue to be scanned; this function never moves funds.

create or replace function private.rotate_tron_wallet_allocation_for_user(
  p_user_id uuid,
  p_expected_address text
)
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
  v_current_address text;
  v_index bigint;
  v_path text;
begin
  if p_user_id is null
     or not exists (select 1 from auth.users u where u.id = p_user_id) then
    raise exception 'Valid user is required';
  end if;

  if p_expected_address is null
     or p_expected_address !~ '^T[1-9A-HJ-NP-Za-km-z]{33}$' then
    raise exception 'Expected TRON address is invalid';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('zc_tron_wallet:' || p_user_id::text, 0)
  );

  select a.address
    into v_current_address
    from private.tron_wallet_allocations a
   where a.user_id = p_user_id
   for update;

  if not found then
    raise exception 'Existing TRON allocation was not found';
  end if;

  if v_current_address is distinct from p_expected_address then
    raise exception 'TRON allocation changed; refusing to rotate a different wallet';
  end if;

  update private.wallet_derivation_counters c
     set next_index = c.next_index + 1
   where c.asset_network_id = 'trx-tron'
   returning c.next_index - 1 into v_index;

  if v_index is null then
    raise exception 'Canonical TRON derivation counter is missing';
  end if;

  v_path := pg_catalog.format('m/44''/195''/0''/0/%s', v_index);

  -- Preserve every previously active destination. The deposit monitor includes
  -- both active and legacy rows, so history at an old address is not discarded.
  update public.user_deposit_addresses
     set address_status = 'legacy'
   where user_id = p_user_id
     and asset_network_id in ('trx-tron', 'usdt-trc20')
     and address_status = 'active';

  -- Reserve a fresh index. The Edge Function derives and verifies its address
  -- before completing and materializing the new active TRX/TRC20 pair.
  update private.tron_wallet_allocations a
     set derivation_index = v_index,
         derivation_path = v_path,
         address = null
   where a.user_id = p_user_id;

  return query
  select a.id, a.derivation_index, a.derivation_path, a.address
    from private.tron_wallet_allocations a
   where a.user_id = p_user_id;
end;
$$;

revoke all on function private.rotate_tron_wallet_allocation_for_user(uuid, text)
  from public, anon, authenticated, service_role;

create or replace function public.rotate_tron_wallet_allocation_for_user(
  p_user_id uuid,
  p_expected_address text
)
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
  select * from private.rotate_tron_wallet_allocation_for_user(p_user_id, p_expected_address);
$$;

revoke all on function public.rotate_tron_wallet_allocation_for_user(uuid, text)
  from public, anon, authenticated;
grant execute on function public.rotate_tron_wallet_allocation_for_user(uuid, text)
  to service_role;
