-- Expose only the Community Group boolean to signed-out visitors.
-- The function runs with caller permissions and is protected by table grants/RLS.
create or replace function public.zc_is_community_group_enabled()
returns boolean
language sql
stable
security invoker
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

drop policy if exists "Public can read community group setting" on public.site_settings;
create policy "Public can read community group setting"
on public.site_settings
for select
to anon
using (setting_key = 'community_group_enabled');
