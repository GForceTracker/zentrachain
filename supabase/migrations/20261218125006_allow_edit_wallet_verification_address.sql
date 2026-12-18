create or replace function public.update_wallet_verification_address(
  p_request_id uuid,
  p_new_address text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_uid uuid := auth.uid();
  v_req public.wallet_verification_requests%rowtype;
  v_address text := btrim(coalesce(p_new_address,''));
  v_network text;
begin
  if v_uid is null then
    raise exception 'Please sign in to edit your payout wallet';
  end if;
  if p_request_id is null then
    raise exception 'Choose a wallet verification request';
  end if;
  if v_address = '' then
    raise exception 'Enter the new payout wallet address';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(v_uid::text, 0));

  select * into v_req
  from public.wallet_verification_requests
  where id = p_request_id
    and user_id = v_uid
  for update;

  if not found then
    raise exception 'Wallet verification request was not found';
  end if;

  if v_req.status <> 'awaiting_deposit'
     or v_req.blockchain_deposit_id is not null
     or v_req.received_amount_usd is not null then
    raise exception 'This address can no longer be edited because its verification transfer has already been detected or reviewed';
  end if;

  v_network := upper(coalesce(v_req.network_code,''));

  if v_network in ('ERC20','BEP20','ETHEREUM') then
    if v_address !~ '^0x[0-9A-Fa-f]{40}$' then
      raise exception 'Enter a valid EVM wallet address';
    end if;
  elsif v_network in ('TRC20','TRON') then
    if v_address !~ '^T[1-9A-HJ-NP-Za-km-z]{33}$' then
      raise exception 'Enter a valid TRON wallet address';
    end if;
  else
    raise exception 'This network does not support payout wallet verification';
  end if;

  if v_req.withdrawal_request_id is not null then
    update public.withdrawal_requests
    set destination_address = v_address,
        updated_at = now()
    where id = v_req.withdrawal_request_id
      and user_id = v_uid
      and status = 'awaiting_wallet_verification';

    if not found then
      raise exception 'The linked withdrawal is no longer awaiting wallet verification';
    end if;
  end if;

  update public.wallet_verification_requests
  set withdrawal_address = v_address,
      updated_at = now()
  where id = p_request_id;

  insert into public.audit_logs(actor_id,action,entity_type,entity_id,details)
  values(
    v_uid,
    'wallet_verification_address_updated',
    'wallet_verification_request',
    p_request_id,
    jsonb_build_object(
      'old_address',v_req.withdrawal_address,
      'new_address',v_address,
      'network',v_req.network_code,
      'withdrawal_request_id',v_req.withdrawal_request_id
    )
  );

  return true;
end;
$function$;

revoke all on function public.update_wallet_verification_address(uuid,text) from public;
revoke all on function public.update_wallet_verification_address(uuid,text) from anon;
grant execute on function public.update_wallet_verification_address(uuid,text) to authenticated, service_role;
