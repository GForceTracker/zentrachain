-- Allow optional verification requests to be started from Settings.
alter table public.wallet_verification_requests
  alter column withdrawal_request_id drop not null;

create unique index if not exists wallet_verification_one_active_request_per_user
  on public.wallet_verification_requests(user_id)
  where status in ('awaiting_deposit','pending_admin');

create or replace function public.create_wallet_verification_request(
  p_asset_network_id text,
  p_withdrawal_address text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $function$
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
$function$;

revoke all on function public.create_wallet_verification_request(text,text) from public;
revoke all on function public.create_wallet_verification_request(text,text) from anon;
grant execute on function public.create_wallet_verification_request(text,text) to authenticated, service_role;

create or replace function public.admin_review_wallet_verification(
  p_request_id uuid,p_approve boolean,p_note text default null
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_uid uuid := auth.uid();
  v_req public.wallet_verification_requests%rowtype;
begin
  if v_uid is null or not (select private.is_admin()) then raise exception 'Administrator access required'; end if;
  if p_request_id is null or p_approve is null then raise exception 'Choose a wallet verification request and an action'; end if;

  select * into v_req from public.wallet_verification_requests where id = p_request_id for update;
  if not found then raise exception 'Wallet verification request not found'; end if;

  if p_approve then
    if v_req.status <> 'pending_admin' or v_req.blockchain_deposit_id is null then
      raise exception 'The matching on-chain deposit has not been confirmed yet';
    end if;
    if not exists (
      select 1
      from public.blockchain_deposits bd
      join public.deposit_requests dr on dr.blockchain_deposit_id = bd.id
      where bd.id = v_req.blockchain_deposit_id
        and bd.user_id = v_req.user_id
        and bd.deposit_status = 'credited'
        and dr.status = 'credited'
        and dr.amount >= v_req.required_amount_usd
        and case
          when upper(v_req.network_code) in ('ERC20','BEP20','ETHEREUM')
            then lower(bd.from_address) = lower(v_req.withdrawal_address)
          else bd.from_address = v_req.withdrawal_address
        end
    ) then raise exception 'The required matching deposit could not be verified on-chain'; end if;

    update public.wallet_verification_requests
    set status='approved',reviewed_by=v_uid,reviewed_at=now(),
        admin_note=nullif(btrim(coalesce(p_note,'')) ,''),updated_at=now()
    where id=p_request_id;

    update public.profiles
    set wallet_verified_address=v_req.withdrawal_address,
        wallet_verified_network=v_req.network_code,
        wallet_verified_at=now(),wallet_verified_by=v_uid,updated_at=now()
    where id=v_req.user_id;

    if v_req.withdrawal_request_id is not null then
      update public.withdrawal_requests
      set status='pending',updated_at=now()
      where id=v_req.withdrawal_request_id and status='awaiting_wallet_verification';
      if not found then raise exception 'The linked withdrawal is no longer awaiting wallet verification'; end if;
    end if;

    insert into public.audit_logs(actor_id,action,entity_type,entity_id,details)
    values(v_uid,'wallet_verification_approved','wallet_verification_request',p_request_id,
      jsonb_build_object('user_id',v_req.user_id,'withdrawal_request_id',v_req.withdrawal_request_id,
        'wallet_address',v_req.withdrawal_address,'network',v_req.network_code,
        'required_amount_usd',v_req.required_amount_usd,'received_amount_usd',v_req.received_amount_usd,
        'deposit_tx_hash',v_req.deposit_tx_hash));
  else
    if v_req.status not in ('awaiting_deposit','pending_admin') then
      raise exception 'This wallet verification request has already been reviewed';
    end if;

    update public.wallet_verification_requests
    set status='declined',reviewed_by=v_uid,reviewed_at=now(),
        admin_note=coalesce(nullif(btrim(coalesce(p_note,'')),''),'Declined by administrator'),updated_at=now()
    where id=p_request_id;

    if v_req.withdrawal_request_id is not null then
      update public.withdrawal_requests
      set status='declined',admin_note='Wallet verification was declined by administrator',
          reviewed_at=now(),updated_at=now()
      where id=v_req.withdrawal_request_id and status='awaiting_wallet_verification';
    end if;

    insert into public.audit_logs(actor_id,action,entity_type,entity_id,details)
    values(v_uid,'wallet_verification_declined','wallet_verification_request',p_request_id,
      jsonb_build_object('user_id',v_req.user_id,'withdrawal_request_id',v_req.withdrawal_request_id,'admin_note',p_note));
  end if;
  return true;
end;
$function$;

create or replace function public.admin_set_wallet_verification_required(p_user_id uuid,p_required boolean)
returns boolean
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null or not (select private.is_admin()) then raise exception 'Administrator access required'; end if;
  if p_user_id is null or p_required is null then raise exception 'Choose a member and a verification setting'; end if;

  update public.profiles
  set wallet_verification_required=p_required,updated_at=now()
  where id=p_user_id;
  if not found then raise exception 'Member not found'; end if;

  if not p_required then
    with cancelled as (
      update public.wallet_verification_requests
      set status='cancelled',reviewed_by=v_uid,reviewed_at=now(),
          admin_note='Wallet verification requirement disabled by administrator',updated_at=now()
      where user_id=p_user_id and status in ('awaiting_deposit','pending_admin')
      returning withdrawal_request_id
    )
    update public.withdrawal_requests wr
    set status='pending',updated_at=now()
    where wr.id in (select withdrawal_request_id from cancelled)
      and wr.status='awaiting_wallet_verification';
  end if;

  insert into public.audit_logs(actor_id,action,entity_type,entity_id,details)
  values(v_uid,'wallet_verification_requirement_updated','profiles',p_user_id,
    jsonb_build_object('wallet_verification_required',p_required));
  return true;
end;
$function$;
