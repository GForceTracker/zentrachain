-- Make manual verification-address changes apply to unpaid open requests.
-- Preserve each member's assigned deposit address and keep completed payment destinations immutable.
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

  update public.wallet_verification_requests w
  set deposit_address = a.address,
      updated_at = now()
  from public.user_deposit_addresses a
  where w.user_id = p_user_id
    and a.id = w.deposit_address_id
    and w.status = 'awaiting_deposit'
    and w.blockchain_deposit_id is null
    and w.received_amount_usd is null;

  if v_network <> '' and v_address <> '' then
    update public.wallet_verification_requests w
    set deposit_address = v_address,
        updated_at = now()
    where w.user_id = p_user_id
      and upper(w.network_code) = v_network
      and w.status = 'awaiting_deposit'
      and w.blockchain_deposit_id is null
      and w.received_amount_usd is null;
  end if;

  insert into public.audit_logs(actor_id,action,entity_type,entity_id,details)
  values(
    v_uid,
    'wallet_verification_deposit_address_updated',
    'profiles',
    p_user_id,
    jsonb_build_object(
      'wallet_verification_deposit_network', nullif(v_network,''),
      'wallet_verification_deposit_address_set', v_address <> '',
      'open_unpaid_requests_updated', true
    )
  );
  return true;
end;
$function$;

revoke all on function public.admin_set_wallet_verification_deposit_address(uuid,text,text) from public;
revoke all on function public.admin_set_wallet_verification_deposit_address(uuid,text,text) from anon;
grant execute on function public.admin_set_wallet_verification_deposit_address(uuid,text,text) to authenticated,service_role;