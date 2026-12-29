-- Member-specific wallet-verification payment destinations.
-- Only new requests use an updated address; active requests retain their saved destination.
alter table public.profiles
  add column if not exists wallet_verification_deposit_address text,
  add column if not exists wallet_verification_deposit_network text;

do $$
begin
  if not exists (select 1 from pg_constraint where conname='profiles_wallet_verification_deposit_address_pair_check' and conrelid='public.profiles'::regclass) then
    alter table public.profiles add constraint profiles_wallet_verification_deposit_address_pair_check
    check ((wallet_verification_deposit_address is null and wallet_verification_deposit_network is null)
      or (wallet_verification_deposit_address is not null
        and wallet_verification_deposit_network in ('TRC20','ERC20','BEP20','ETHEREUM','TRON')
        and ((wallet_verification_deposit_network in ('ERC20','BEP20','ETHEREUM') and wallet_verification_deposit_address ~ '^0x[0-9A-Fa-f]{40}$')
          or (wallet_verification_deposit_network in ('TRC20','TRON') and wallet_verification_deposit_address ~ '^T[1-9A-HJ-NP-Za-km-z]{33}$'))));
  end if;
end
$$;

create unique index if not exists profiles_wallet_verification_deposit_address_unique
on public.profiles (wallet_verification_deposit_network,
  (case when wallet_verification_deposit_network in ('ERC20','BEP20','ETHEREUM') then lower(wallet_verification_deposit_address) else wallet_verification_deposit_address end))
where wallet_verification_deposit_address is not null;

revoke update (wallet_verification_deposit_address,wallet_verification_deposit_network) on public.profiles from authenticated;

CREATE OR REPLACE FUNCTION public.admin_set_wallet_verification_deposit_address(p_user_id uuid, p_network_code text, p_address text)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_uid uuid := auth.uid();
  v_network text := upper(btrim(coalesce(p_network_code,'')));
  v_address text := btrim(coalesce(p_address,''));
  v_asset text;
begin
  if v_uid is null or not (select private.is_admin()) then
    raise exception 'Administrator access required';
  end if;
  if p_user_id is null then
    raise exception 'Choose a member';
  end if;

  if v_network = '' and v_address = '' then
    update public.profiles
    set wallet_verification_deposit_address = null,
        wallet_verification_deposit_network = null,
        updated_at = now()
    where id = p_user_id;
    if not found then raise exception 'Member not found'; end if;
  else
    if v_network not in ('TRC20','ERC20','BEP20','ETHEREUM','TRON') then
      raise exception 'Choose a supported verification payment network';
    end if;
    if v_address = '' then
      raise exception 'Enter the verification payment address';
    end if;

    if v_network in ('ERC20','BEP20','ETHEREUM') then
      if v_address !~ '^0x[0-9A-Fa-f]{40}$' then
        raise exception 'Enter a valid EVM address for this network';
      end if;
    elsif v_address !~ '^T[1-9A-HJ-NP-Za-km-z]{33}$' then
      raise exception 'Enter a valid TRON address for this network';
    end if;

    select asset_code into v_asset
    from public.crypto_asset_networks
    where upper(network_code) = v_network
      and is_enabled = true
      and (
        (v_network in ('TRC20','ERC20','BEP20') and upper(asset_code) = 'USDT')
        or (v_network = 'ETHEREUM' and upper(asset_code) = 'ETH')
        or (v_network = 'TRON' and upper(asset_code) = 'TRX')
      )
    limit 1;
    if v_asset is null then
      raise exception 'This verification network is not currently enabled';
    end if;

    if exists (
      select 1 from public.profiles p
      where p.id <> p_user_id
        and upper(coalesce(p.wallet_verification_deposit_network,'')) = v_network
        and p.wallet_verification_deposit_address is not null
        and case
          when v_network in ('ERC20','BEP20','ETHEREUM')
            then lower(p.wallet_verification_deposit_address) = lower(v_address)
          else p.wallet_verification_deposit_address = v_address
        end
    ) then
      raise exception 'This verification payment address is already assigned to another member';
    end if;

    if exists (
      select 1 from public.user_deposit_addresses a
      where a.user_id <> p_user_id
        and upper(a.network_code) = v_network
        and a.address_status in ('active','legacy')
        and case
          when v_network in ('ERC20','BEP20','ETHEREUM')
            then lower(a.address) = lower(v_address)
          else a.address = v_address
        end
    ) then
      raise exception 'This address is already assigned as another member’s deposit wallet';
    end if;

    update public.profiles
    set wallet_verification_deposit_address = v_address,
        wallet_verification_deposit_network = v_network,
        updated_at = now()
    where id = p_user_id;
    if not found then raise exception 'Member not found'; end if;
  end if;

  insert into public.audit_logs(actor_id,action,entity_type,entity_id,details)
  values(
    v_uid,
    'wallet_verification_deposit_address_updated',
    'profiles',
    p_user_id,
    jsonb_build_object(
      'wallet_verification_deposit_network', nullif(v_network,''),
      'wallet_verification_deposit_address_set', v_address <> ''
    )
  );
  return true;
end;
$function$
;
revoke all on function public.admin_set_wallet_verification_deposit_address(uuid,text,text) from public;
revoke all on function public.admin_set_wallet_verification_deposit_address(uuid,text,text) from anon;
grant execute on function public.admin_set_wallet_verification_deposit_address(uuid,text,text) to authenticated,service_role;

CREATE OR REPLACE FUNCTION public.create_wallet_verification_request(p_asset_network_id text, p_withdrawal_address text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_uid uuid := auth.uid();
  v_network public.crypto_asset_networks%rowtype;
  v_deposit public.user_deposit_addresses%rowtype;
  v_profile public.profiles%rowtype;
  v_global_minimum numeric;
  v_deposit_minimum numeric;
  v_required_amount numeric;
  v_request_id uuid;
  v_address text := btrim(coalesce(p_withdrawal_address,''));
begin
  if v_uid is null then
    raise exception 'Please sign in to verify a wallet';
  end if;
  if p_asset_network_id is null or btrim(p_asset_network_id) = '' then
    raise exception 'Choose a supported wallet network';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(v_uid::text, 0));

  select * into v_profile from public.profiles where id = v_uid;
  if not found then raise exception 'Account profile could not be found'; end if;
  if not coalesce(v_profile.wallet_verification_required,false) then
    raise exception 'Wallet verification is not enabled for this account';
  end if;
  if v_address = '' then raise exception 'Enter the payout wallet address you want to verify'; end if;

  select * into v_network
  from public.crypto_asset_networks
  where id = p_asset_network_id and is_enabled = true;
  if not found then raise exception 'This wallet network is not currently available'; end if;

  if not (
    (upper(v_network.asset_code) = 'USDT' and upper(v_network.network_code) in ('TRC20','ERC20','BEP20'))
    or (upper(v_network.asset_code) = 'ETH' and upper(v_network.network_code) = 'ETHEREUM')
    or (upper(v_network.asset_code) = 'TRX' and upper(v_network.network_code) = 'TRON')
  ) then
    raise exception 'Wallet verification supports USDT TRC20/ERC20/BEP20, ETH Ethereum, and TRX TRON only';
  end if;

  if upper(v_network.network_code) in ('ERC20','BEP20','ETHEREUM') then
    if v_address !~ '^0x[0-9A-Fa-f]{40}$' then raise exception 'Enter a valid EVM wallet address'; end if;
  else
    if v_address !~ '^T[1-9A-HJ-NP-Za-km-z]{33}$' then raise exception 'Enter a valid TRON wallet address'; end if;
  end if;

  if v_profile.wallet_verified_address is not null
     and upper(coalesce(v_profile.wallet_verified_network,'')) = upper(v_network.network_code) then
    if upper(v_network.network_code) in ('ERC20','BEP20','ETHEREUM')
       and lower(v_profile.wallet_verified_address) = lower(v_address) then
      raise exception 'This payout wallet is already verified';
    elsif upper(v_network.network_code) not in ('ERC20','BEP20','ETHEREUM')
       and v_profile.wallet_verified_address = v_address then
      raise exception 'This payout wallet is already verified';
    end if;
  end if;

  if exists (
    select 1 from public.wallet_verification_requests
    where user_id = v_uid and status in ('awaiting_deposit','pending_admin')
  ) then
    raise exception 'You already have a wallet verification in progress. Open the current request from Settings to continue';
  end if;

  select numeric_value into v_global_minimum
  from public.site_settings where setting_key = 'wallet_verification_min_usd';
  select numeric_value into v_deposit_minimum
  from public.site_settings where setting_key = 'minimum_deposit_usd';

  v_required_amount := greatest(
    coalesce(v_profile.wallet_verification_min_usd, v_global_minimum, 25),
    coalesce(v_deposit_minimum, 0.01)
  );

  select * into v_deposit
  from public.user_deposit_addresses
  where user_id = v_uid and asset_network_id = p_asset_network_id and address_status = 'active'
  limit 1;
  if not found then raise exception 'Your personal deposit address is not ready yet. Please retry'; end if;

  if v_profile.wallet_verification_deposit_address is not null
     and upper(coalesce(v_profile.wallet_verification_deposit_network,'')) = upper(v_network.network_code) then
    v_deposit.address := v_profile.wallet_verification_deposit_address;
  end if;

  insert into public.wallet_verification_requests (
    withdrawal_request_id,user_id,asset_network_id,asset_code,network_code,
    withdrawal_address,deposit_address_id,deposit_address,required_amount_usd,status
  ) values (
    null,v_uid,v_network.id,upper(v_network.asset_code),upper(v_network.network_code),
    v_address,v_deposit.id,v_deposit.address,v_required_amount,'awaiting_deposit'
  )
  returning id into v_request_id;

  insert into public.audit_logs(actor_id,action,entity_type,entity_id,details)
  values (
    v_uid,'wallet_verification_started_from_settings','wallet_verification_request',v_request_id,
    jsonb_build_object('asset',upper(v_network.asset_code),'network',upper(v_network.network_code),
      'required_amount_usd',v_required_amount,'withdrawal_address',v_address,'withdrawal_request_id',null)
  );

  return v_request_id;
end;
$function$
;
CREATE OR REPLACE FUNCTION public.request_gforce_withdrawal_v2(p_amount numeric, p_asset text, p_network text, p_destination text, p_crypto_amount numeric, p_usd_price numeric)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
  v_member_wallet_deposit_address text;
  v_member_wallet_deposit_network text;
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
    wallet_verification_min_usd,
    wallet_verification_deposit_address,
    wallet_verification_deposit_network
  into
    v_requires_verification,
    v_verified_address,
    v_verified_network,
    v_member_wallet_minimum,
    v_member_wallet_deposit_address,
    v_member_wallet_deposit_network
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

    if v_member_wallet_deposit_address is not null
       and upper(coalesce(v_member_wallet_deposit_network,'')) = v_network then
      v_deposit_address.address := v_member_wallet_deposit_address;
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
$function$
;
CREATE OR REPLACE FUNCTION public.process_confirmed_monitored_deposit(p_blockchain_deposit_id uuid, p_amount_usd numeric)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_chain public.blockchain_deposits%rowtype;
  v_req public.deposit_requests%rowtype;
  v_wallet_req public.wallet_verification_requests%rowtype;
  v_intent public.plan_deposit_intents%rowtype;
  v_req_id uuid;
  v_intent_id uuid;
  v_ledger_id uuid;
  v_auto_result jsonb;
  v_existing_ledger uuid;
  v_minimum_deposit numeric;
  v_payment_matches boolean := false;
  v_admin_id uuid;
begin
  if p_amount_usd is null or p_amount_usd <= 0 then
    raise exception 'Invalid confirmed USD amount';
  end if;

  select * into v_chain
  from public.blockchain_deposits
  where id = p_blockchain_deposit_id
  for update;

  if not found then raise exception 'Blockchain deposit not found'; end if;

  if v_chain.deposit_status = 'credited' then
    select id into v_req_id
    from public.deposit_requests
    where blockchain_deposit_id = v_chain.id
    limit 1;
    return jsonb_build_object('ok',true,'already_credited',true,'deposit_request_id',v_req_id);
  end if;

  if v_chain.deposit_status in ('verification_pending','verification_approved','verification_rejected') then
    select id into v_req_id
    from public.wallet_verification_requests
    where blockchain_deposit_id = v_chain.id
    limit 1;
    return jsonb_build_object(
      'ok',true,
      'verification_pending',v_chain.deposit_status='verification_pending',
      'verification_processed',true,
      'wallet_verification_request_id',v_req_id,
      'deposit_status',v_chain.deposit_status
    );
  end if;

  if v_chain.deposit_status <> 'confirmed' then
    raise exception 'Blockchain deposit is not confirmed';
  end if;

  if not (
    (upper(v_chain.asset_code) = 'USDT' and upper(v_chain.network_code) in ('TRC20','ERC20','BEP20'))
    or (upper(v_chain.asset_code) = 'BTC' and upper(v_chain.network_code) = 'BITCOIN')
    or (upper(v_chain.asset_code) = 'ETH' and upper(v_chain.network_code) = 'ETHEREUM')
    or (upper(v_chain.asset_code) = 'TRX' and upper(v_chain.network_code) = 'TRON')
    or (upper(v_chain.asset_code) = 'DOGE' and upper(v_chain.network_code) = 'DOGECOIN')
    or (upper(v_chain.asset_code) = 'SOL' and upper(v_chain.network_code) = 'SOLANA')
  ) then
    raise exception 'Unsupported asset and network combination for automatic credit';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_chain.user_id::text,0));

  -- A user's active verification request takes priority over normal deposits.
  -- Every transfer arriving at that request's personal deposit address is
  -- quarantined for admin review. The exact sender and amount are checked
  -- separately, and only the admin can approve the wallet.
  select w.* into v_wallet_req
  from public.wallet_verification_requests w
  join public.profiles p on p.id=w.user_id
  where w.user_id=v_chain.user_id
    and p.wallet_verification_required=true
    and w.status='awaiting_deposit'
    and w.deposit_address_id=v_chain.address_id
    and case
      when upper(w.network_code) in ('ERC20','BEP20','ETHEREUM')
        then lower(v_chain.to_address)=lower(w.deposit_address)
      else v_chain.to_address=w.deposit_address
    end
    and w.asset_network_id=v_chain.asset_network_id
    and upper(w.asset_code)=upper(v_chain.asset_code)
    and upper(w.network_code)=upper(v_chain.network_code)
    and v_chain.detected_at >= w.created_at
  order by w.created_at desc
  limit 1
  for update of w;

  if found then
    v_payment_matches :=
      p_amount_usd >= v_wallet_req.required_amount_usd
      and v_chain.from_address is not null
      and btrim(v_chain.from_address) <> ''
      and case
        when upper(v_wallet_req.network_code) in ('ERC20','BEP20','ETHEREUM')
          then lower(v_chain.from_address)=lower(v_wallet_req.withdrawal_address)
        else v_chain.from_address=v_wallet_req.withdrawal_address
      end;

    update public.wallet_verification_requests
    set status='pending_admin',
        blockchain_deposit_id=v_chain.id,
        deposit_tx_hash=v_chain.tx_hash,
        received_amount_usd=round(p_amount_usd,6),
        received_from_address=v_chain.from_address,
        verification_payment_matches=v_payment_matches,
        updated_at=now()
    where id=v_wallet_req.id;

    update public.blockchain_deposits
    set deposit_status='verification_pending'
    where id=v_chain.id;

    for v_admin_id in
      select p.id from public.profiles p where p.role='admin'
    loop
      insert into public.user_notifications(
        user_id,notification_type,title,message,metadata,reference_id
      ) values (
        v_admin_id,
        'wallet_verification_payment',
        'Wallet verification payment received',
        coalesce((select nullif(btrim(p.full_name),'') from public.profiles p where p.id=v_chain.user_id),'A member')
          || ' sent ' || round(p_amount_usd,2)::text || ' USD for wallet verification on '
          || upper(v_chain.asset_code) || ' ' || upper(v_chain.network_code)
          || '. ' || case when v_payment_matches then 'Payment meets the wallet and amount checks; admin approval is required.'
                          else 'Payment needs review because the sender or amount does not match the verification requirements.' end,
        jsonb_build_object(
          'wallet_verification_request_id',v_wallet_req.id,
          'member_id',v_chain.user_id,
          'blockchain_deposit_id',v_chain.id,
          'amount_usd',round(p_amount_usd,6),
          'required_amount_usd',v_wallet_req.required_amount_usd,
          'from_address',v_chain.from_address,
          'withdrawal_address',v_wallet_req.withdrawal_address,
          'network',upper(v_chain.network_code),
          'asset',upper(v_chain.asset_code),
          'payment_matches',v_payment_matches,
          'tx_hash',v_chain.tx_hash
        ),
        v_wallet_req.id
      );
    end loop;

    insert into public.audit_logs(actor_id,action,entity_type,entity_id,details)
    values(
      null,
      'wallet_verification_payment_quarantined',
      'wallet_verification_request',
      v_wallet_req.id,
      jsonb_build_object(
        'user_id',v_chain.user_id,
        'blockchain_deposit_id',v_chain.id,
        'amount_usd',round(p_amount_usd,6),
        'required_amount_usd',v_wallet_req.required_amount_usd,
        'from_address',v_chain.from_address,
        'payment_matches',v_payment_matches,
        'tx_hash',v_chain.tx_hash,
        'deposit_balance_credited',false
      )
    );

    return jsonb_build_object(
      'ok',true,
      'verification_pending',true,
      'verification_payment_matches',v_payment_matches,
      'wallet_verification_request_id',v_wallet_req.id,
      'user_id',v_chain.user_id,
      'amount_usd',round(p_amount_usd,6),
      'deposit_balance_credited',false
    );
  end if;

  -- Keep the normal deposit minimum for non-verification transfers.
  select numeric_value into v_minimum_deposit
  from public.site_settings
  where setting_key='minimum_deposit_usd';
  if p_amount_usd < coalesce(v_minimum_deposit,0.01) then
    return jsonb_build_object('ok',true,'below_minimum',true,'amount_usd',round(p_amount_usd,6));
  end if;

  select * into v_req
  from public.deposit_requests
  where user_id=v_chain.user_id
    and upper(network)=upper(v_chain.network_code)
    and (tx_hash=v_chain.tx_hash or coalesce(btrim(tx_hash),'')='')
    and status in ('pending','under_review','approved','credited')
  order by
    case when tx_hash=v_chain.tx_hash then 0 else 1 end,
    created_at desc
  limit 1
  for update;

  if found then
    v_req_id:=v_req.id;

    select id into v_existing_ledger
    from public.ledger_entries
    where user_id=v_chain.user_id
      and entry_type='deposit'
      and reference_type='deposit_request'
      and reference_id=v_req_id
    limit 1;

    if v_existing_ledger is not null then
      update public.deposit_requests
      set blockchain_deposit_id=v_chain.id
      where id=v_req_id and blockchain_deposit_id is null;

      update public.blockchain_deposits
      set deposit_status='credited',credited_at=pg_catalog.now()
      where id=v_chain.id;

      return jsonb_build_object('ok',true,'already_credited',true,'deposit_request_id',v_req_id);
    end if;

    update public.deposit_requests
    set amount=round(p_amount_usd,6),
        tx_hash=v_chain.tx_hash,
        status='credited',
        admin_note=coalesce(nullif(admin_note,''),'Automatic blockchain confirmation'),
        blockchain_deposit_id=v_chain.id,
        auto_purchase_status=case when plan_deposit_intent_id is null then 'not_requested' else 'pending' end
    where id=v_req_id;
  else
    select * into v_intent
    from public.plan_deposit_intents
    where user_id=v_chain.user_id
      and status='pending'
      and expires_at>pg_catalog.now()
    order by created_at desc
    limit 1
    for update;

    if found then v_intent_id:=v_intent.id; end if;

    insert into public.deposit_requests
      (user_id,amount,asset,network,tx_hash,status,admin_note,
       plan_id,plan_deposit_intent_id,auto_purchase_status,blockchain_deposit_id)
    values
      (v_chain.user_id,round(p_amount_usd,6),'USDT',upper(v_chain.network_code),
       v_chain.tx_hash,'credited','Automatic blockchain deposit credit',
       v_intent.plan_id,v_intent_id,
       case when v_intent_id is null then 'not_requested' else 'pending' end,
       v_chain.id)
    returning id into v_req_id;
  end if;

  insert into public.ledger_entries
    (user_id,amount,entry_type,description,reference_type,reference_id)
  values
    (v_chain.user_id,round(p_amount_usd,6),'deposit',
     'Deposit received — verified on-chain','deposit_request',v_req_id)
  returning id into v_ledger_id;

  select plan_deposit_intent_id into v_intent_id
  from public.deposit_requests where id=v_req_id;

  v_auto_result:=private.zc_apply_plan_deposit_intent(
    v_chain.user_id,v_req_id,v_intent_id,round(p_amount_usd,6),NULL
  );

  update public.blockchain_deposits
  set deposit_status='credited',credited_at=pg_catalog.now()
  where id=v_chain.id;

  insert into public.audit_logs(actor_id,action,entity_type,entity_id,details)
  values(
    null,'blockchain_deposit_credited','deposit_request',v_req_id,
    jsonb_build_object(
      'blockchain_deposit_id',v_chain.id,
      'user_id',v_chain.user_id,
      'amount_usd',round(p_amount_usd,6),
      'auto_purchase',v_auto_result
    )
  );

  return jsonb_build_object(
    'ok',true,
    'already_credited',false,
    'deposit_request_id',v_req_id,
    'user_id',v_chain.user_id,
    'amount_usd',round(p_amount_usd,6),
    'auto_purchase',v_auto_result
  );
end;
$function$
;
CREATE OR REPLACE FUNCTION public.admin_review_wallet_verification(p_request_id uuid, p_approve boolean, p_note text DEFAULT NULL::text)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_uid uuid:=auth.uid();
  v_req public.wallet_verification_requests%rowtype;
begin
  if v_uid is null or not (select private.is_admin()) then
    raise exception 'Administrator access required';
  end if;
  if p_request_id is null or p_approve is null then
    raise exception 'Choose a wallet verification request and an action';
  end if;

  select * into v_req
  from public.wallet_verification_requests
  where id=p_request_id
  for update;

  if not found then raise exception 'Wallet verification request not found'; end if;

  if p_approve then
    if v_req.status<>'pending_admin' or v_req.blockchain_deposit_id is null then
      raise exception 'A confirmed verification payment is required before approval';
    end if;
    if not v_req.verification_payment_matches then
      raise exception 'This payment does not meet the required amount and sender-wallet checks. Decline it and ask the member to submit the correct transfer.';
    end if;
    if not exists (
      select 1
      from public.blockchain_deposits bd
      where bd.id=v_req.blockchain_deposit_id
        and bd.user_id=v_req.user_id
        and bd.address_id=v_req.deposit_address_id
        and case
          when upper(v_req.network_code) in ('ERC20','BEP20','ETHEREUM')
            then lower(bd.to_address)=lower(v_req.deposit_address)
          else bd.to_address=v_req.deposit_address
        end
        and bd.asset_network_id=v_req.asset_network_id
        and upper(bd.asset_code)=upper(v_req.asset_code)
        and upper(bd.network_code)=upper(v_req.network_code)
        and bd.tx_hash=v_req.deposit_tx_hash
        and bd.deposit_status='verification_pending'
        and bd.from_address is not null
        and case
          when upper(v_req.network_code) in ('ERC20','BEP20','ETHEREUM')
            then lower(bd.from_address)=lower(v_req.withdrawal_address)
          else bd.from_address=v_req.withdrawal_address
        end
        and v_req.received_amount_usd>=v_req.required_amount_usd
        and v_req.received_from_address is not null
        and case
          when upper(v_req.network_code) in ('ERC20','BEP20','ETHEREUM')
            then lower(v_req.received_from_address)=lower(v_req.withdrawal_address)
          else v_req.received_from_address=v_req.withdrawal_address
        end
    ) then
      raise exception 'The transfer no longer matches the verification request. No wallet was approved.';
    end if;

    update public.wallet_verification_requests
    set status='approved',
        reviewed_by=v_uid,
        reviewed_at=now(),
        admin_note=nullif(btrim(coalesce(p_note,'')),''),
        updated_at=now()
    where id=p_request_id;

    update public.profiles
    set wallet_verified_address=v_req.withdrawal_address,
        wallet_verified_network=v_req.network_code,
        wallet_verified_at=now(),
        wallet_verified_by=v_uid,
        updated_at=now()
    where id=v_req.user_id;

    update public.blockchain_deposits
    set deposit_status='verification_approved'
    where id=v_req.blockchain_deposit_id
      and deposit_status='verification_pending';

    if v_req.withdrawal_request_id is not null then
      update public.withdrawal_requests
      set status='pending',updated_at=now()
      where id=v_req.withdrawal_request_id
        and status='awaiting_wallet_verification';
      if not found then
        raise exception 'The linked withdrawal is no longer awaiting wallet verification';
      end if;
    end if;

    insert into public.audit_logs(actor_id,action,entity_type,entity_id,details)
    values(
      v_uid,'wallet_verification_approved','wallet_verification_request',p_request_id,
      jsonb_build_object(
        'user_id',v_req.user_id,
        'withdrawal_request_id',v_req.withdrawal_request_id,
        'wallet_address',v_req.withdrawal_address,
        'network',v_req.network_code,
        'required_amount_usd',v_req.required_amount_usd,
        'received_amount_usd',v_req.received_amount_usd,
        'received_from_address',v_req.received_from_address,
        'deposit_tx_hash',v_req.deposit_tx_hash,
        'deposit_balance_credited',false
      )
    );
  else
    if v_req.status not in ('awaiting_deposit','pending_admin') then
      raise exception 'This wallet verification request has already been reviewed';
    end if;

    update public.wallet_verification_requests
    set status='declined',
        reviewed_by=v_uid,
        reviewed_at=now(),
        admin_note=coalesce(nullif(btrim(coalesce(p_note,'')),''),'Declined by administrator'),
        updated_at=now()
    where id=p_request_id;

    if v_req.blockchain_deposit_id is not null then
      update public.blockchain_deposits
      set deposit_status='verification_rejected'
      where id=v_req.blockchain_deposit_id
        and deposit_status='verification_pending';
    end if;

    if v_req.withdrawal_request_id is not null then
      update public.withdrawal_requests
      set status='declined',
          admin_note='Wallet verification was declined by administrator',
          reviewed_at=now(),
          updated_at=now()
      where id=v_req.withdrawal_request_id
        and status='awaiting_wallet_verification';
    end if;

    insert into public.audit_logs(actor_id,action,entity_type,entity_id,details)
    values(
      v_uid,'wallet_verification_declined','wallet_verification_request',p_request_id,
      jsonb_build_object(
        'user_id',v_req.user_id,
        'withdrawal_request_id',v_req.withdrawal_request_id,
        'received_amount_usd',v_req.received_amount_usd,
        'received_from_address',v_req.received_from_address,
        'admin_note',p_note,
        'deposit_balance_credited',false
      )
    );
  end if;

  return true;
end;
$function$
;