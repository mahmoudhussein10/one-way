-- 002_settings.sql — settings key/value table (Phase 3 integration).
--
-- The privacy-policy draft editor (api/admin/settings.js) needs a place to
-- store drafts. Settings are JSON documents keyed by name; the only key in
-- use today is `privacy_policy` ({text, updated_at, updated_by,
-- status:'draft'}). Drafts are NEVER published by this table — publishing
-- requires owner approval through a separate step that does not exist yet.
--
-- RLS follows migration 001: anon gets nothing; authenticated reads for all
-- staff roles; writes for owner / administrator only. service_role has full
-- access (the API uses the secret key).

begin;

create table if not exists public.settings (
  key text primary key,
  value jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  updated_by uuid references public.profiles (id)
);

alter table public.settings enable row level security;

revoke all on public.settings from anon, authenticated;
grant all on public.settings to service_role;
grant select on public.settings to authenticated;

drop policy if exists settings_select on public.settings;
create policy settings_select on public.settings for select to authenticated
  using (public.current_profile_role() in
    ('owner', 'administrator', 'media_buyer', 'sales_manager', 'sales_agent', 'analyst'));

drop policy if exists settings_write on public.settings;
create policy settings_write on public.settings for all to authenticated
  using (public.current_profile_role() in ('owner', 'administrator'))
  with check (public.current_profile_role() in ('owner', 'administrator'));

commit;
