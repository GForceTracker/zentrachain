
create table if not exists private.telegram_bot_admins (
 telegram_user_id text primary key, chat_id text not null, is_owner boolean not null default false,
 added_by uuid references public.profiles(id) on delete set null, created_at timestamptz not null default now(),
 constraint telegram_bot_admins_user_id_format check (telegram_user_id ~ '^[0-9]{4,20}$'),
 constraint telegram_bot_admins_chat_id_format check (chat_id ~ '^[0-9]{4,20}$'),
 constraint telegram_bot_admins_private_chat_match check (chat_id=telegram_user_id)
);
revoke all on table private.telegram_bot_admins from public,anon,authenticated;
grant all on table private.telegram_bot_admins to postgres,service_role;
insert into private.telegram_bot_admins(telegram_user_id,chat_id,is_owner,added_by)
select admin_telegram_user_id,admin_chat_id,true,admin_user_id from private.telegram_bot_config where singleton=1
on conflict(telegram_user_id) do update set chat_id=excluded.chat_id,is_owner=true,added_by=coalesce(private.telegram_bot_admins.added_by,excluded.added_by);

create or replace function public.zc_get_telegram_settings() returns jsonb language plpgsql security definer set search_path=''
as $function$
declare v_uid uuid:=auth.uid();v_row private.telegram_bot_config%rowtype;v_admins jsonb;
begin
 if v_uid is null or not exists(select 1 from public.profiles p where p.id=v_uid and p.role='admin') then raise exception 'Administrator access required'; end if;
 select * into v_row from private.telegram_bot_config where singleton=1;
 if not found then return jsonb_build_object('configured',false,'enabled',false,'admin_users','[]'::jsonb); end if;
 if v_row.admin_user_id<>v_uid then raise exception 'Telegram bot settings belong to another administrator.'; end if;
 select coalesce(jsonb_agg(jsonb_build_object('telegram_user_id',a.telegram_user_id,'chat_id',a.chat_id,'is_owner',a.is_owner,'created_at',a.created_at) order by a.is_owner desc,a.created_at asc),'[]'::jsonb) into v_admins from private.telegram_bot_admins a;
 return jsonb_build_object('configured',true,'enabled',v_row.enabled,'bot_username',v_row.bot_username,'admin_chat_id',v_row.admin_chat_id,'admin_telegram_user_id',v_row.admin_telegram_user_id,'admin_users',v_admins,'token_saved',v_row.token_secret_id is not null,'updated_at',v_row.updated_at);
end;
$function$;

create or replace function public.zc_add_telegram_admin(p_telegram_user_id text) returns jsonb language plpgsql security definer set search_path=''
as $function$
declare v_uid uuid:=auth.uid();v_config private.telegram_bot_config%rowtype;v_inserted integer:=0;
begin
 if v_uid is null or not exists(select 1 from public.profiles p where p.id=v_uid and p.role='admin') then raise exception 'Administrator access required'; end if;
 select * into v_config from private.telegram_bot_config where singleton=1;
 if not found then raise exception 'Connect a Telegram bot before adding managers'; end if;
 if v_config.admin_user_id<>v_uid then raise exception 'Only the administrator who connected this bot can manage Telegram User IDs'; end if;
 if p_telegram_user_id is null or p_telegram_user_id !~ '^[0-9]{4,20}$' then raise exception 'Enter a numeric Telegram User ID (4–20 digits)'; end if;
 insert into private.telegram_bot_admins(telegram_user_id,chat_id,is_owner,added_by) values(p_telegram_user_id,p_telegram_user_id,false,v_uid) on conflict(telegram_user_id) do nothing;
 get diagnostics v_inserted=row_count;
 return jsonb_build_object('ok',true,'added',v_inserted=1,'telegram_user_id',p_telegram_user_id);
end;
$function$;

create or replace function public.zc_remove_telegram_admin(p_telegram_user_id text) returns jsonb language plpgsql security definer set search_path=''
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
  update private.telegram_bot_admins set is_owner=(telegram_user_id=v_next.telegram_user_id);
  update private.telegram_bot_config set admin_telegram_user_id=v_next.telegram_user_id,admin_chat_id=v_next.chat_id,updated_at=now() where singleton=1;
 end if;
 return jsonb_build_object('ok',true,'removed',true,'telegram_user_id',p_telegram_user_id);
end;
$function$;

create or replace function public.zc_delete_telegram_config() returns jsonb language plpgsql security definer set search_path=''
as $function$
declare v_uid uuid:=auth.uid();v_secret_id uuid;v_owner_id uuid;
begin
 if v_uid is null or not exists(select 1 from public.profiles p where p.id=v_uid and p.role='admin') then raise exception 'Administrator access required'; end if;
 select token_secret_id,admin_user_id into v_secret_id,v_owner_id from private.telegram_bot_config where singleton=1;
 if v_owner_id is not null and v_owner_id<>v_uid then raise exception 'Only the administrator who connected this bot can disconnect it.'; end if;
 delete from private.telegram_bot_sessions where true;
 delete from private.telegram_bot_admins where true;
 delete from private.telegram_bot_config where singleton=1;
 if v_secret_id is not null then delete from vault.secrets where id=v_secret_id; end if;
 return jsonb_build_object('ok',true,'deleted',true);
end;
$function$;

create or replace function public.zc_telegram_runtime_config() returns jsonb language plpgsql security definer set search_path=''
as $function$
declare v_row private.telegram_bot_config%rowtype;v_token text;v_admins jsonb;
begin
 if coalesce(nullif(current_setting('request.jwt.claim.role',true),''),(nullif(current_setting('request.jwt.claims',true),'')::jsonb->>'role'),'')<>'service_role' then raise exception 'Service role required'; end if;
 select * into v_row from private.telegram_bot_config where singleton=1;
 if not found then return jsonb_build_object('configured',false,'enabled',false,'admin_users','[]'::jsonb); end if;
 select d.decrypted_secret into v_token from vault.decrypted_secrets d where d.id=v_row.token_secret_id;
 select coalesce(jsonb_agg(jsonb_build_object('telegram_user_id',a.telegram_user_id,'chat_id',a.chat_id) order by a.is_owner desc,a.created_at asc),jsonb_build_array(jsonb_build_object('telegram_user_id',v_row.admin_telegram_user_id,'chat_id',v_row.admin_chat_id))) into v_admins from private.telegram_bot_admins a;
 return jsonb_build_object('configured',true,'enabled',v_row.enabled,'bot_token',v_token,'admin_chat_id',v_row.admin_chat_id,'admin_telegram_user_id',v_row.admin_telegram_user_id,'admin_users',v_admins,'webhook_secret',v_row.webhook_secret,'bot_username',v_row.bot_username,'admin_user_id',v_row.admin_user_id);
end;
$function$;

create or replace function public.zc_save_telegram_config(p_bot_token text,p_admin_chat_id text,p_admin_telegram_user_id text,p_webhook_secret text,p_bot_username text)
returns jsonb language plpgsql security definer set search_path=''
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
 update private.telegram_bot_admins set is_owner=false;
 insert into private.telegram_bot_admins(telegram_user_id,chat_id,is_owner,added_by) values(p_admin_telegram_user_id,p_admin_chat_id,true,v_uid)
 on conflict(telegram_user_id) do update set chat_id=excluded.chat_id,is_owner=true,added_by=coalesce(private.telegram_bot_admins.added_by,excluded.added_by);
 return jsonb_build_object('ok',true,'bot_username',p_bot_username,'admin_chat_id',p_admin_chat_id,'enabled',false);
end;
$function$;

revoke all on function public.zc_add_telegram_admin(text) from public,anon;
revoke all on function public.zc_remove_telegram_admin(text) from public,anon;
grant execute on function public.zc_add_telegram_admin(text) to authenticated;
grant execute on function public.zc_remove_telegram_admin(text) to authenticated;
