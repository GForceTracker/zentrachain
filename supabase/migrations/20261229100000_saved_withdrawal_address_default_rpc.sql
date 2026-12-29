create or replace function public.set_saved_withdrawal_address_default(p_address_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then raise exception 'Authentication required'; end if;
  if p_address_id is null then raise exception 'Choose a saved withdrawal address'; end if;
  update public.saved_withdrawal_addresses
     set is_default = false, updated_at = now()
   where user_id = v_uid;
  update public.saved_withdrawal_addresses
     set is_default = true, updated_at = now()
   where id = p_address_id and user_id = v_uid;
  if not found then raise exception 'Saved withdrawal address not found'; end if;
end;
$function$;
revoke all on function public.set_saved_withdrawal_address_default(uuid) from public;
grant execute on function public.set_saved_withdrawal_address_default(uuid) to authenticated;
