
create or replace function public.zc_save_telegram_config(
 p_bot_token text,
 p_admin_chat_id text,
 p_admin_telegram_user_id text,
 p_webhook_secret text,
 p_bot_username text
) returns jsonb
language plpgsql security definer set search_path=''
as $function$
declare v_uid uuid:=auth.uid();v_old_secret_id uuid;v_new_secret_id uuid;
begin
 if v_uid is null or not exists(select 1 from public.profiles p where p.id=v_uid and p.role='admin') then raise exception 'Administrator access required'; end if;
 if exists(select 1 from private.telegram_bot_config c where c.singleton=1 and c.admin_user_id<>v_uid) then raise exception 'This Telegram bot is connected by another administrator.'; end if;
 if p_bot_token is null or length(p_bot_token)<30 or length(p_bot_token)>200 or p_bot_token !~ '^[0-9]{5,}:[A-Za-z0-9_-]{20,}$' then raise exception 'The Telegram bot token format is invalid'; end if;
 if p_admin_chat_id is null or p_admin_chat_id !~ '^[0-9]{4,20}$' then raise exception 'Telegram private chat ID must be numeric'; end if;
 if p_admin_telegram_user_id is null or p_admin_telegram_user_id !~ '^[0-9]{4,20}$' or p_admin_chat_id<>p_admin_telegram_user_id then raise exception 'Telegram private chat and administrator user IDs must match'; end if;
 if p_webhook_secret is null or length(p_webhook_secret)<32 or length(p_webhook_secret)>128 or p_webhook_secret !~ '^[A-Za-z0-9_-]+$' then raise exception 'Webhook verification secret is invalid'; end if;
 if p_bot_username is null or p_bot_username !~ '^[A-Za-z0-9_]{5,32}$' then raise exception 'Telegram did not return a valid bot username'; end if;
 select c.token_secret_id into v_old_secret_id from private.telegram_bot_config c where c.singleton=1;
 v_new_secret_id:=vault.create_secret(p_bot_token,'telegram_bot_token_'||gen_random_uuid()::text,'ZentraChain Telegram admin bot token');
 insert into private.telegram_bot_config(singleton,token_secret_id,admin_chat_id,admin_telegram_user_id,webhook_secret,bot_username,admin_user_id,enabled,updated_at)
 values(1,v_new_secret_id,p_admin_chat_id,p_admin_telegram_user_id,p_webhook_secret,p_bot_username,v_uid,false,now())
 on conflict(singleton) do update set token_secret_id=excluded.token_secret_id,admin_chat_id=excluded.admin_chat_id,admin_telegram_user_id=excluded.admin_telegram_user_id,webhook_secret=excluded.webhook_secret,bot_username=excluded.bot_username,admin_user_id=excluded.admin_user_id,enabled=false,updated_at=now();
 if v_old_secret_id is not null then delete from vault.secrets where id=v_old_secret_id; end if;
 update private.telegram_bot_admins set is_owner=false where is_owner is true;
 insert into private.telegram_bot_admins(telegram_user_id,chat_id,is_owner,added_by) values(p_admin_telegram_user_id,p_admin_chat_id,true,v_uid)
 on conflict(telegram_user_id) do update set chat_id=excluded.chat_id,is_owner=true,added_by=coalesce(private.telegram_bot_admins.added_by,excluded.added_by);
 return jsonb_build_object('ok',true,'bot_username',p_bot_username,'admin_chat_id',p_admin_chat_id,'enabled',false);
end;
$function$;

create or replace function public.zc_remove_telegram_admin(p_telegram_user_id text)
returns jsonb language plpgsql security definer set search_path=''
as $function$
declare v_uid uuid:=auth.uid();v_config private.telegram_bot_config%rowtype;v_was_owner boolean:=false;v_next private.telegram_bot_admins%rowtype;v_count integer:=0;
begin
 if v_uid is null or not exists(select 1 from public.profiles p where p.id=v_uid and p.role='admin') then raise exception 'Administrator access required'; end if;
 select * into v_config from private.telegram_bot_config where singleton=1;
 if not found then return jsonb_build_object('ok',true,'removed',false); end if;
 if v_config.admin_user_id<>v_uid then raise exception 'Only the administrator who connected this bot can manage Telegram User IDs'; end if;
 select coalesce(bool_or(a.is_owner),false) into v_was_owner from private.telegram_bot_admins a where a.telegram_user_id=p_telegram_user_id;
 delete from private.telegram_bot_admins where telegram_user_id=p_telegram_user_id;
 get diagnostics v_count=row_count;
 if v_count=0 then return jsonb_build_object('ok',true,'removed',false); end if;
 if not exists(select 1 from private.telegram_bot_admins) then raise exception 'At least one Telegram User ID must remain. Add another manager before removing the last one.'; end if;
 if v_was_owner then
  select * into v_next from private.telegram_bot_admins order by created_at asc,telegram_user_id asc limit 1;
  update private.telegram_bot_admins set is_owner=(telegram_user_id=v_next.telegram_user_id)
  where is_owner is distinct from (telegram_user_id=v_next.telegram_user_id);
  update private.telegram_bot_config set admin_telegram_user_id=v_next.telegram_user_id,admin_chat_id=v_next.chat_id,updated_at=now() where singleton=1;
 end if;
 return jsonb_build_object('ok',true,'removed',true,'telegram_user_id',p_telegram_user_id);
end;
$function$;
