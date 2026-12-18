-- Allow a member-specific wallet verification amount override.
-- NULL means use the global wallet_verification_min_usd setting.

alter table public.profiles
  add column if not exists wallet_verification_min_usd numeric;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'profiles_wallet_verification_min_usd_check'
      and conrelid = 'public.profiles'::regclass
  ) then
    alter table public.profiles
      add constraint profiles_wallet_verification_min_usd_check
      check (
        wallet_verification_min_usd is null
        or wallet_verification_min_usd between 0.01 and 1000000
      );
  end if;
end
$$;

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

  update public.profiles
  set wallet_verification_min_usd = v_amount,
      updated_at = now()
  where id = p_user_id;

  if not found then
    raise exception 'Member not found';
  end if;

  insert into public.audit_logs(actor_id, action, entity_type, entity_id, details)
  values (
    v_uid,
    'wallet_verification_amount_updated',
    'profiles',
    p_user_id,
    jsonb_build_object('wallet_verification_min_usd', v_amount)
  );

  return v_amount;
end;
$function$;

revoke all on function public.admin_set_wallet_verification_amount(uuid, numeric) from public;
revoke all on function public.admin_set_wallet_verification_amount(uuid, numeric) from anon;
grant execute on function public.admin_set_wallet_verification_amount(uuid, numeric) to authenticated, service_role;
