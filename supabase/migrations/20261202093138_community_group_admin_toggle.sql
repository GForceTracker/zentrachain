-- Global, administrator-controlled Community Group feature switch.
-- The default is ON so current deployments retain their existing behaviour.
insert into public.site_settings (setting_key, numeric_value)
values ('community_group_enabled', 1)
on conflict (setting_key) do nothing;

-- A public read-only flag is required on the visitor page (including signed-out
-- visitors). The function returns only one boolean and never exposes settings.
create or replace function public.zc_is_community_group_enabled()
returns boolean
language sql
stable
security definer
set search_path = ''
as $function$
  select coalesce(
    (
      select s.numeric_value <> 0
      from public.site_settings as s
      where s.setting_key = 'community_group_enabled'
    ),
    true
  );
$function$;

revoke all on function public.zc_is_community_group_enabled() from public;
grant execute on function public.zc_is_community_group_enabled() to anon, authenticated;

-- Prevent members from joining or using the message room while the feature is off.
drop policy if exists "Users can join community once" on public.community_members;
create policy "Users can join community once"
on public.community_members
for insert
to authenticated
with check (
  user_id = (select auth.uid())
  and status = 'active'
  and restriction_note is null
  and (select public.zc_is_community_group_enabled())
);

drop policy if exists "Active and muted members read community messages" on public.community_messages;
create policy "Active and muted members read community messages"
on public.community_messages
for select
to authenticated
using (
  (select private.is_admin())
  or (
    (select public.zc_is_community_group_enabled())
    and exists (
      select 1
      from public.community_members as m
      where m.user_id = (select auth.uid())
        and m.status in ('active', 'muted')
    )
  )
);

drop policy if exists "Active members send community messages" on public.community_messages;
create policy "Active members send community messages"
on public.community_messages
for insert
to authenticated
with check (
  (select public.zc_is_community_group_enabled())
  and sender_id = (select auth.uid())
  and deleted_at is null
  and deleted_by is null
  and exists (
    select 1
    from public.community_members as m
    where m.user_id = (select auth.uid())
      and m.status = 'active'
  )
);

-- Stop creating group-message notifications at the database source while OFF.
create or replace function private.zc_notify_community_message()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
declare
  sender_name text := coalesce(nullif(btrim(new.author_name), ''), 'A member');
  preview text;
begin
  if new.deleted_at is not null
    or not public.zc_is_community_group_enabled() then
    return new;
  end if;

  if nullif(btrim(coalesce(new.body, '')), '') is null then
    preview := 'Shared a photo in the group chat.';
  else
    preview := left(regexp_replace(btrim(new.body), '\s+', ' ', 'g'), 180);
  end if;

  insert into public.user_notifications (
    user_id,
    notification_type,
    title,
    message,
    metadata
  )
  select
    m.user_id,
    'group_chat_message',
    sender_name || ' sent a message in Group Chat',
    preview,
    jsonb_build_object(
      'room', 'community',
      'message_id', new.id,
      'sender_id', new.sender_id,
      'sender_name', sender_name
    )
  from public.community_members as m
  where m.user_id <> new.sender_id
    and m.status in ('active', 'muted');

  return new;
end;
$function$;

revoke all on function private.zc_notify_community_message() from public, anon, authenticated;

drop trigger if exists zc_notify_community_message_members on public.community_messages;
create trigger zc_notify_community_message_members
after insert on public.community_messages
for each row
execute function private.zc_notify_community_message();
