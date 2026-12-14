-- Allow verified Telegram bot managers to review the same withdrawal requests
-- and use the same approval/decline/ignore functions as the website admin console.
-- This RPC is callable only by the service role. It independently checks the
-- connected bot and manager allow-list, then runs the existing website RPCs
-- under the connected website administrator identity for consistent audit logs.

create or replace function public.zc_telegram_review_withdrawal(
  p_telegram_user_id text,
  p_request_id uuid,
  p_action text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_role text;
  v_admin_user_id uuid;
  v_enabled boolean;
  v_action text := lower(btrim(coalesce(p_action, '')));
  v_old_sub text;
  v_old_role text;
  v_old_claims text;
  v_reference text;
begin
  v_role := coalesce(
    nullif(current_setting('request.jwt.claim.role', true), ''),
    (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role'),
    ''
  );
  if v_role <> 'service_role' then
    raise exception 'Service role required';
  end if;

  if p_telegram_user_id is null or p_telegram_user_id !~ '^[0-9]{4,20}$' then
    raise exception 'Invalid Telegram User ID';
  end if;
  if p_request_id is null then
    raise exception 'Choose a withdrawal request';
  end if;
  if v_action not in ('approve', 'decline', 'ignore') then
    raise exception 'Unsupported withdrawal action';
  end if;

  select c.admin_user_id, c.enabled
    into v_admin_user_id, v_enabled
  from private.telegram_bot_config c
  where c.singleton = 1;

  if not found or v_admin_user_id is null or v_enabled is not true then
    raise exception 'Telegram admin bot is not active';
  end if;

  if not exists (
    select 1
    from private.telegram_bot_admins a
    where a.telegram_user_id = p_telegram_user_id
      and a.chat_id = p_telegram_user_id
  ) then
    raise exception 'This Telegram User ID is not authorized to review withdrawals';
  end if;

  if not exists (
    select 1
    from public.profiles p
    where p.id = v_admin_user_id
      and p.role = 'admin'
  ) then
    raise exception 'The connected website administrator is no longer active';
  end if;

  -- The website RPCs require auth.uid() and private.is_admin(). The Telegram
  -- webhook has already verified the bot secret and this manager's private chat;
  -- the allow-list check above is repeated here before impersonating the owner.
  v_old_sub := current_setting('request.jwt.claim.sub', true);
  v_old_role := current_setting('request.jwt.claim.role', true);
  v_old_claims := current_setting('request.jwt.claims', true);

  perform set_config('request.jwt.claim.sub', v_admin_user_id::text, true);
  perform set_config('request.jwt.claim.role', 'authenticated', true);
  perform set_config(
    'request.jwt.claims',
    jsonb_build_object('sub', v_admin_user_id::text, 'role', 'authenticated')::text,
    true
  );

  begin
    if v_action = 'approve' then
      v_reference := public.admin_approve_gforce_withdrawal(p_request_id);
    elsif v_action = 'decline' then
      perform public.admin_decline_gforce_withdrawal(p_request_id, null);
    else
      perform public.admin_ignore_gforce_withdrawal(p_request_id, null);
    end if;
  exception when others then
    perform set_config('request.jwt.claim.sub', coalesce(v_old_sub, ''), true);
    perform set_config('request.jwt.claim.role', coalesce(v_old_role, ''), true);
    perform set_config('request.jwt.claims', coalesce(v_old_claims, ''), true);
    raise;
  end;

  perform set_config('request.jwt.claim.sub', coalesce(v_old_sub, ''), true);
  perform set_config('request.jwt.claim.role', coalesce(v_old_role, ''), true);
  perform set_config('request.jwt.claims', coalesce(v_old_claims, ''), true);

  if v_action = 'approve' then
    return jsonb_build_object(
      'ok', true,
      'action', 'approve',
      'status', 'approved',
      'request_id', p_request_id,
      'payout_reference', v_reference,
      'payment_sent', false
    );
  elsif v_action = 'decline' then
    return jsonb_build_object(
      'ok', true,
      'action', 'decline',
      'status', 'declined',
      'request_id', p_request_id,
      'reservation_released', true
    );
  else
    return jsonb_build_object(
      'ok', true,
      'action', 'ignore',
      'status', 'voided',
      'request_id', p_request_id,
      'funds_returned', false
    );
  end if;
end;
$function$;

revoke all on function public.zc_telegram_review_withdrawal(text, uuid, text)
  from public, anon, authenticated;
grant execute on function public.zc_telegram_review_withdrawal(text, uuid, text)
  to service_role;
