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
      where user_id=p_user_id
        and withdrawal_request_id is not null
        and status in ('awaiting_deposit','pending_admin')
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
