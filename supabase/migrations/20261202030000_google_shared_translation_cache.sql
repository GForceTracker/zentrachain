create table if not exists public.zc_translation_cache (
  cache_key text primary key check (cache_key ~ '^[a-f0-9]{64}$'),
  source_lang text not null check (source_lang in (
    'auto','en','zh','hi','es','ar','fr','bn','pt','ru','ur','id','de','ja','sw',
    'ko','tr','vi','fa','it','nl','pl','th','ms','uk','el','ro','sv','cs','he','ta'
  )),
  target_lang text not null check (target_lang in (
    'en','zh','hi','es','ar','fr','bn','pt','ru','ur','id','de','ja','sw',
    'ko','tr','vi','fa','it','nl','pl','th','ms','uk','el','ro','sv','cs','he','ta'
  )),
  source_text text not null check (char_length(source_text) between 1 and 3000),
  translated_text text not null check (char_length(translated_text) between 1 and 6000),
  provider text not null default 'google-gtx',
  created_at timestamptz not null default now()
);

create index if not exists zc_translation_cache_target_created_idx
  on public.zc_translation_cache (target_lang, created_at desc);

alter table public.zc_translation_cache enable row level security;

-- Translation cache content is accessed only by the server-side Edge Function.
-- Browser clients must never read or write this table directly.
revoke all on table public.zc_translation_cache from anon, authenticated;
grant all on table public.zc_translation_cache to service_role;

comment on table public.zc_translation_cache is
  'Shared Google Translate text cache. Access restricted to the zc-translate Edge Function service role.';
