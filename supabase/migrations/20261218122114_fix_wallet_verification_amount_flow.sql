-- Use member-specific wallet verification amount for new requests,
-- and refresh active requests when an administrator edits that member's amount.

create or replace function public.request_gforce_withdrawal_v2(
  p_amount numeric,
  p_asset text,
  p_network text,
  p_destination text,
  p_crypto_amount numeric,
  p_usd_price numeric
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_uid uuid := auth.uid();
  v_id uuid;
  v_min_withdrawal numeric;
  v_max_withdrawal numeric;
  v_available numeric(20,8);
  v_amount numeric(20,8);
  v_requires_verification boolean := false;
  v_verified_address text;
  v_verified_network text;
  v_member_wallet_minimum numeric;
  v_deposit_address public.user_deposit_addresses%rowtype;
  v_asset text := upper(coalesce(p_asset,''));
  v_network text := upper(coalesce(p_network,''));
  v_destination text := btrim(coalesce(p_destination,''));
  v_wallet_minimum numeric;
  v_existing_request uuid;
  v_status text := 'pending';
begin
  if v_uid is null then
    raise exception 'Authentication required';
  end if;

  if exists (
    select 1 from public.profiles
    where id = v_uid and payout_frozen = true
  ) then
    raise exception 'Withdrawals are paused on this account. Please contact support.';
  end if;

  select numeric_value into v_min_withdrawal
  from public.site_settings where setting_key = 'minimum_withdrawal_usd';
  select numeric_value into v_max_withdrawal
  from public.site_settings where setting_key = 'maximum_withdrawal_usd';

  v_min_withdrawal := coalesce(v_min_withdrawal, 0.01);
  v_max_withdrawal := coalesce(v_max_withdrawal, 10000000);
  v_amount := round(p_amount, 8);

  if v_amount is null or v_amount < v_min_withdrawal or v_amount > v_max_withdrawal then
    raise exception 'Withdrawal amount must be between % and % USD', v_min_withdrawal, v_max_withdrawal;
  end if;

  if v_asset not in ('USDT','BTC','ETH','TRX','SOL','DOGE') then
    raise exception 'Unsupported asset';
  end if;
  if v_network not in ('TRC20','ERC20','BEP20','BITCOIN','ETHEREUM','TRON','SOLANA','DOGECOIN') then
    raise exception 'Unsupported network';
  end if;
  if not (
    (v_asset = 'USDT' and v_network in ('TRC20','ERC20','BEP20'))
    or (v_asset = 'BTC' and v_network = 'BITCOIN')
    or (v_asset = 'ETH' and v_network = 'ETHEREUM')
    or (v_asset = 'TRX' and v_network = 'TRON')
    or (v_asset = 'SOL' and v_network = 'SOLANA')
    or (v_asset = 'DOGE' and v_network = 'DOGECOIN')
  ) then
    raise exception 'Asset and network do not match';
  end if;

  if p_crypto_amount is null or p_crypto_amount <= 0
     or p_usd_price is null or p_usd_price <= 0 then
    raise exception 'Invalid conversion quote';
  end if;
  if abs((p_crypto_amount * p_usd_price) - v_amount) > greatest(0.02, v_amount * 0.002) then
    raise exception 'Conversion quote does not match the USD amount';
  end if;
  if length(v_destination) < 20 or length(v_destination) > 150 then
    raise exception 'Invalid destination address';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(v_uid::text, 0));
  perform public.zc_settle_gforce_investments();

  select
    coalesce(wallet_verification_required, false),
    wallet_verified_address,
    wallet_verified_network,
    wallet_verification_min_usd
  into
    v_requires_verification,
    v_verified_address,
    v_verified_network,
    v_member_wallet_minimum
  from public.profiles
  where id = v_uid;

  if v_requires_verification
     and not (
       v_verified_address is not null
       and v_verified_network is not null
       and upper(v_verified_network) = v_network
       and case
         when v_network in ('ERC20','BEP20','ETHEREUM')
           then lower(v_verified_address) = lower(v_destination)
         else v_verified_address = v_destination
       end
     ) then

    if not (
      (v_asset = 'USDT' and v_network in ('TRC20','ERC20','BEP20'))
      or (v_asset = 'ETH' and v_network = 'ETHEREUM')
      or (v_asset = 'TRX' and v_network = 'TRON')
    ) then
      raise exception 'Wallet verification is currently supported on USDT TRC20, ERC20 and BEP20, ETH Ethereum, and TRX TRON only. Please select a supported network or contact support.';
    end if;

    select * into v_deposit_address
    from public.user_deposit_addresses as a
    where a.user_id = v_uid
      and a.asset_code = v_asset
      and a.network_code = v_network
      and a.address_status = 'active'
    limit 1;

    if not found then
      raise exception 'Your verification deposit address is not ready. Please retry the withdrawal.';
    end if;

    select numeric_value into v_wallet_minimum
    from public.site_settings
    where setting_key = 'wallet_verification_min_usd';

    v_wallet_minimum := coalesce(v_member_wallet_minimum, v_wallet_minimum, 25);

    select w.withdrawal_request_id into v_existing_request
    from public.wallet_verification_requests as w
    where w.user_id = v_uid
      and w.status in ('awaiting_deposit','pending_admin')
    order by w.created_at desc
    limit 1
    for update;

    if v_existing_request is not null then
      raise exception 'A wallet verification request is already in progress. Complete it or contact support before starting another withdrawal.';
    end if;

    v_status := 'awaiting_wallet_verification';
  end if;

  v_available := private.zc_available_funds(v_uid);
  if v_amount > v_available then
    raise exception 'Insufficient Available Funds. Available: % USD', round(v_available, 2);
  end if;

  insert into public.withdrawal_requests
    (user_id, amount, asset, network, destination_address, crypto_amount, usd_price, status)
  values
    (v_uid, v_amount, v_asset, v_network, v_destination, p_crypto_amount, p_usd_price, v_status)
  returning id into v_id;

  if v_status = 'awaiting_wallet_verification' then
    insert into public.wallet_verification_requests (
      withdrawal_request_id, user_id, asset_network_id, asset_code, network_code,
      withdrawal_address, deposit_address_id, deposit_address, required_amount_usd, status
    ) values (
      v_id, v_uid, v_deposit_address.asset_network_id, v_asset, v_network,
      v_destination, v_deposit_address.id, v_deposit_address.address, v_wallet_minimum, 'awaiting_deposit'
    );
  end if;

  return v_id;
end;
$function$;

create or replace function public.admin_set_wallet_verification_amount(
  p_user_id uuid,
  p_amount numeric
)
returns numeric
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_uid uuid := auth.uid();
  v_amount numeric;
  v_global_minimum numeric;
  v_effective_amount numeric;
begin
  if v_uid is null or not (select private.is_admin()) then
    raise exception 'Administrator access required';
  end if;

  if p_user_id is null then
    raise exception 'Choose a member';
  end if;

  if p_amount is not null and (p_amount < 0.01 or p_amount > 1000000) then
    raise exception 'Verification amount must be between $0.01 and $1,000,000';
  end if;

  v_amount := case when p_amount is null then null else round(p_amount, 8) end;

  select numeric_value into v_global_minimum
  from public.site_settings
  where setting_key = 'wallet_verification_min_usd';

  v_effective_amount := coalesce(v_amount, v_global_minimum, 25);

  update public.profiles
  set wallet_verification_min_usd = v_amount,
      updated_at = now()
  where id = p_user_id;

  if not found then
    raise exception 'Member not found';
  end if;

  update public.wallet_verification_requests as w
  set required_amount_usd = v_effective_amount,
      status = case
        when w.received_amount_usd is not null
         and w.received_amount_usd >= v_effective_amount
         and w.blockchain_deposit_id is not null
          then 'pending_admin'
        else 'awaiting_deposit'
      end,
      blockchain_deposit_id = case
        when w.received_amount_usd is not null
         and w.received_amount_usd >= v_effective_amount
         and w.blockchain_deposit_id is not null
          then w.blockchain_deposit_id
        else null
      end,
      deposit_tx_hash = case
        when w.received_amount_usd is not null
         and w.received_amount_usd >= v_effective_amount
         and w.blockchain_deposit_id is not null
          then w.deposit_tx_hash
        else null
      end,
      received_amount_usd = case
        when w.received_amount_usd is not null
         and w.received_amount_usd >= v_effective_amount
         and w.blockchain_deposit_id is not null
          then w.received_amount_usd
        else null
      end,
      updated_at = now()
  where w.user_id = p_user_id
    and w.status in ('awaiting_deposit','pending_admin');

  insert into public.audit_logs(actor_id, action, entity_type, entity_id, details)
  values (
    v_uid,
    'wallet_verification_amount_updated',
    'profiles',
    p_user_id,
    jsonb_build_object(
      'wallet_verification_min_usd', v_amount,
      'effective_verification_amount_usd', v_effective_amount
    )
  );

  return v_amount;
end;
$function$;

revoke all on function public.admin_set_wallet_verification_amount(uuid, numeric) from public;
revoke all on function public.admin_set_wallet_verification_amount(uuid, numeric) from anon;
grant execute on function public.admin_set_wallet_verification_amount(uuid, numeric) to authenticated, service_role;

-- Backfill already-open requests so existing members stop seeing the stale default.
with effective_amounts as (
  select
    p.id as user_id,
    coalesce(
      p.wallet_verification_min_usd,
      (select numeric_value from public.site_settings where setting_key='wallet_verification_min_usd'),
      25
    ) as amount_usd
  from public.profiles p
)
update public.wallet_verification_requests as w
set required_amount_usd = e.amount_usd,
    status = case
      when w.received_amount_usd is not null
       and w.received_amount_usd >= e.amount_usd
       and w.blockchain_deposit_id is not null
        then 'pending_admin'
      else 'awaiting_deposit'
    end,
    blockchain_deposit_id = case
      when w.received_amount_usd is not null
       and w.received_amount_usd >= e.amount_usd
       and w.blockchain_deposit_id is not null
        then w.blockchain_deposit_id
      else null
    end,
    deposit_tx_hash = case
      when w.received_amount_usd is not null
       and w.received_amount_usd >= e.amount_usd
       and w.blockchain_deposit_id is not null
        then w.deposit_tx_hash
      else null
    end,
    received_amount_usd = case
      when w.received_amount_usd is not null
       and w.received_amount_usd >= e.amount_usd
       and w.blockchain_deposit_id is not null
        then w.received_amount_usd
      else null
    end,
    updated_at = now()
from effective_amounts e
where e.user_id = w.user_id
  and w.status in ('awaiting_deposit','pending_admin')
  and w.required_amount_usd is distinct from e.amount_usd;
