-- One Way Finance platform — migration 001
-- Core data model: profiles, campaigns, versioned landing pages and form
-- schemas, leads metadata, CRM (events/notes/tags), scoring rules,
-- ad spend, admin sessions, audit log. RLS on every table.
--
-- Design notes (see docs/SCHEMA_CONTRACT.md):
-- * The existing public.leads table is EXTENDED, never recreated. New
--   columns are nullable or defaulted so existing rows keep working.
-- * Roles: owner, administrator, media_buyer, sales_manager, sales_agent,
--   analyst. The API layer (service_role) is the enforcement point in
--   production; RLS is defense-in-depth for direct PostgREST access.
-- * CONTRACT DEVIATION — helper name: the contract names the role helper
--   public.current_role(), but CURRENT_ROLE is a reserved keyword in
--   PostgreSQL (docs Appendix C, "SQL Key Words") and cannot be used as a
--   function name, even quoted it would collide with the built-in
--   `SELECT current_role` special syntax. The helper is therefore
--   public.current_profile_role(). The contract should be amended.
-- * On a hosted Supabase project the auth schema, auth.users and auth.uid()
--   already exist and the guarded blocks below are no-ops. On a plain
--   PostgreSQL (local dev / real-DB validation) a minimal auth.users stub
--   and a null-returning auth.uid() stub are created so the migration
--   applies cleanly; real Auth flows are validated only against Supabase.
-- * Requires PostgreSQL 13+ (gen_random_uuid() is built in).
-- * Idempotent-safe where reasonable: IF NOT EXISTS / OR REPLACE / guarded
--   DO blocks, so re-running the file on an already-migrated database is
--   a no-op for DDL (policies are dropped and recreated).

begin;

-- ---------------------------------------------------------------------------
-- Roles used by the policies. On Supabase these already exist; on a plain
-- Postgres they are created (no LOGIN — they are only ever assumed via
-- SET ROLE / PostgREST, never used to log in directly).
-- ---------------------------------------------------------------------------
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then
    create role anon;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then
    create role authenticated;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    -- BYPASSRLS matches Supabase, where service_role bypasses RLS (the
    -- API uses the secret key). Without it, plain-Postgres service_role
    -- is blocked by RLS (no policy names it) and the API cannot read or
    -- write anything. No-op on Supabase: the role already exists there.
    create role service_role with bypassrls;
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- Auth stubs for plain Postgres. No-ops on Supabase.
-- ---------------------------------------------------------------------------
create schema if not exists auth;

create table if not exists auth.users (
  id uuid primary key
);

do $$
begin
  if not exists (
    select 1 from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'auth' and p.proname = 'uid'
  ) then
    create function auth.uid() returns uuid
      language sql stable
      as $func$ select null::uuid $func$;
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- profiles — one row per Supabase Auth user, carrying the platform role.
-- ---------------------------------------------------------------------------
create table if not exists public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  email text not null,
  display_name text,
  role text not null check (role in (
    'owner', 'administrator', 'media_buyer',
    'sales_manager', 'sales_agent', 'analyst'
  )),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- campaigns — one slug = one public URL /c/<slug>.
-- landing_page_id / form_schema_id FKs are added after landing_pages and
-- form_schemas exist (circular reference: pages/schemas point at campaigns).
-- ---------------------------------------------------------------------------
create table if not exists public.campaigns (
  id uuid primary key default gen_random_uuid(),
  slug text unique not null,
  name text not null,
  objective text,
  platform text,
  status text not null default 'draft'
    check (status in ('draft', 'published', 'paused', 'archived')),
  offer jsonb not null default '{}'::jsonb,
  tracking jsonb not null default '{}'::jsonb,
  created_by uuid references public.profiles (id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  published_at timestamptz,
  archived_at timestamptz
);

create table if not exists public.landing_pages (
  id uuid primary key default gen_random_uuid(),
  campaign_id uuid not null references public.campaigns (id) on delete cascade,
  template text not null default 'original-v1',
  content jsonb not null default '{}'::jsonb,
  status text not null default 'draft' check (status in ('draft', 'published')),
  version int not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.landing_page_versions (
  id uuid primary key default gen_random_uuid(),
  landing_page_id uuid not null references public.landing_pages (id) on delete cascade,
  version int not null,
  content jsonb not null,
  created_by uuid references public.profiles (id),
  note text,
  created_at timestamptz not null default now(),
  unique (landing_page_id, version)
);

create table if not exists public.form_schemas (
  id uuid primary key default gen_random_uuid(),
  campaign_id uuid not null references public.campaigns (id) on delete cascade,
  name text not null,
  version int not null default 1,
  fields jsonb not null default '[]'::jsonb,
  steps jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.form_schema_versions (
  id uuid primary key default gen_random_uuid(),
  form_schema_id uuid not null references public.form_schemas (id) on delete cascade,
  version int not null,
  fields jsonb not null,
  created_by uuid references public.profiles (id),
  created_at timestamptz not null default now(),
  unique (form_schema_id, version)
);

-- The two pointer columns (added idempotently; plain ADD COLUMN would
-- fail on re-run, so guard via information_schema). They must exist
-- before the FK constraints below are added.
do $$
begin
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'campaigns'
      and column_name = 'landing_page_id'
  ) then
    alter table public.campaigns add column landing_page_id uuid;
  end if;
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'campaigns'
      and column_name = 'form_schema_id'
  ) then
    alter table public.campaigns add column form_schema_id uuid;
  end if;
end $$;

-- Now that landing_pages / form_schemas exist, wire the campaign pointers.
do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'campaigns_landing_page_id_fkey'
  ) then
    alter table public.campaigns
      add constraint campaigns_landing_page_id_fkey
      foreign key (landing_page_id) references public.landing_pages (id);
  end if;
  if not exists (
    select 1 from pg_constraint where conname = 'campaigns_form_schema_id_fkey'
  ) then
    alter table public.campaigns
      add constraint campaigns_form_schema_id_fkey
      foreign key (form_schema_id) references public.form_schemas (id);
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- leads — EXTEND the existing table (created by supabase/setup.sql).
-- The CREATE TABLE IF NOT EXISTS below only matters on a fresh database
-- where setup.sql was never applied; it reproduces the original columns.
-- ---------------------------------------------------------------------------
create table if not exists public.leads (
  id text primary key,
  created_at timestamptz not null,
  idempotency_hash text not null unique,
  encrypted jsonb not null
);

do $$
begin
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'leads'
      and column_name = 'campaign_id'
  ) then
    alter table public.leads add column campaign_id uuid references public.campaigns (id);
  end if;
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'leads'
      and column_name = 'status'
  ) then
    alter table public.leads add column status text not null default 'new'
      check (status in (
        'new', 'pending_review', 'contacted', 'no_answer', 'interested',
        'qualified', 'not_qualified', 'documents_pending', 'approved',
        'rejected', 'converted'
      ));
  end if;
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'leads'
      and column_name = 'phone_hash'
  ) then
    alter table public.leads add column phone_hash text;
  end if;
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'leads'
      and column_name = 'assigned_to'
  ) then
    alter table public.leads add column assigned_to uuid references public.profiles (id);
  end if;
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'leads'
      and column_name = 'follow_up_at'
  ) then
    alter table public.leads add column follow_up_at timestamptz;
  end if;
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'leads'
      and column_name = 'score'
  ) then
    alter table public.leads add column score int not null default 0;
  end if;
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'leads'
      and column_name = 'score_reasons'
  ) then
    alter table public.leads add column score_reasons jsonb not null default '[]'::jsonb;
  end if;
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'leads'
      and column_name = 'attribution'
  ) then
    alter table public.leads add column attribution jsonb not null default '{}'::jsonb;
  end if;
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'leads'
      and column_name = 'form_schema_version'
  ) then
    alter table public.leads add column form_schema_version int;
  end if;
end $$;

create index if not exists leads_campaign_id_idx on public.leads (campaign_id);
create index if not exists leads_status_idx on public.leads (status);
create index if not exists leads_phone_hash_idx on public.leads (phone_hash);
create index if not exists leads_created_at_desc_idx on public.leads (created_at desc);
create index if not exists leads_assigned_to_idx on public.leads (assigned_to);
create index if not exists leads_follow_up_at_idx on public.leads (follow_up_at);

-- ---------------------------------------------------------------------------
-- CRM history / notes / tags
-- ---------------------------------------------------------------------------
create table if not exists public.lead_events (
  id uuid primary key default gen_random_uuid(),
  lead_id text not null references public.leads (id) on delete cascade,
  type text not null,
  actor uuid references public.profiles (id),
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
-- Event types: page_view, form_start, form_submit, status_change,
-- note_added, tag_added, assigned, follow_up_set, duplicate_flagged,
-- score_computed.

create table if not exists public.lead_notes (
  id uuid primary key default gen_random_uuid(),
  lead_id text not null references public.leads (id) on delete cascade,
  author uuid references public.profiles (id),
  body text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.lead_tags (
  id uuid primary key default gen_random_uuid(),
  name text unique not null
);

create table if not exists public.lead_tag_links (
  lead_id text not null references public.leads (id) on delete cascade,
  tag_id uuid not null references public.lead_tags (id) on delete cascade,
  primary key (lead_id, tag_id)
);

-- ---------------------------------------------------------------------------
-- Scoring rules (data, never code), ad spend, admin sessions, audit log
-- ---------------------------------------------------------------------------
create table if not exists public.scoring_rules (
  id uuid primary key default gen_random_uuid(),
  campaign_id uuid references public.campaigns (id) on delete cascade,
  name text not null,
  version int not null default 1,
  rules jsonb not null default '[]'::jsonb,
  is_active boolean not null default true,
  created_by uuid references public.profiles (id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.ad_spend (
  id uuid primary key default gen_random_uuid(),
  campaign_id uuid not null references public.campaigns (id) on delete cascade,
  spend_date date not null,
  platform text not null,
  spend numeric(12, 2) not null default 0,
  impressions int not null default 0,
  clicks int not null default 0,
  source text not null default 'manual' check (source in ('manual', 'meta')),
  created_by uuid references public.profiles (id),
  created_at timestamptz not null default now(),
  unique (campaign_id, spend_date, platform, source)
);

create table if not exists public.admin_sessions (
  id_hash text primary key,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

create table if not exists public.audit_log (
  id uuid primary key default gen_random_uuid(),
  actor uuid references public.profiles (id),
  action text not null,
  entity text not null,
  entity_id text,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- Role helper.
-- SECURITY DEFINER + owned by the migration role so it bypasses RLS when
-- reading profiles (otherwise profiles policies calling it would recurse).
-- Returns null when the caller has no profile row (e.g. anon, or the
-- plain-Postgres auth.uid() stub) — policies then deny by default.
-- ---------------------------------------------------------------------------
create or replace function public.current_profile_role()
returns text
language sql
stable
security definer
set search_path = public
as $$
  select role from public.profiles where id = auth.uid();
$$;

revoke all on function public.current_profile_role() from public;
grant execute on function public.current_profile_role() to anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Row level security.
-- anon: NO policies at all (deny by default).
-- authenticated: role-scoped policies via public.current_profile_role().
-- service_role: bypasses RLS (Supabase grants it BYPASSRLS; on plain
-- Postgres the migration role / superuser likewise bypasses it).
-- Simplification recorded: the roles matrix gives Sales Manager "team"
-- scope and Media Buyer "campaign" scope for leads; there is no team model
-- in this contract, so Sales Manager sees all leads and Media Buyer sees
-- leads of campaigns they created. Team scoping is a later contract change.
-- ---------------------------------------------------------------------------
alter table public.profiles enable row level security;
alter table public.campaigns enable row level security;
alter table public.landing_pages enable row level security;
alter table public.landing_page_versions enable row level security;
alter table public.form_schemas enable row level security;
alter table public.form_schema_versions enable row level security;
alter table public.leads enable row level security;
alter table public.lead_events enable row level security;
alter table public.lead_notes enable row level security;
alter table public.lead_tags enable row level security;
alter table public.lead_tag_links enable row level security;
alter table public.scoring_rules enable row level security;
alter table public.ad_spend enable row level security;
alter table public.admin_sessions enable row level security;
alter table public.audit_log enable row level security;

-- Grants: anon gets nothing anywhere. authenticated gets the operations
-- its policies may allow (policies still scope every row); service_role
-- gets everything. (Grants alone grant nothing under RLS without a
-- matching policy, and policies alone grant nothing without a grant.)
-- Limit privilege changes to platform-owned tables; preserve unrelated
-- objects that may already exist in the production public schema.
revoke all on public.profiles, public.campaigns, public.landing_pages,
  public.landing_page_versions, public.form_schemas, public.form_schema_versions,
  public.leads, public.lead_events, public.lead_notes, public.lead_tags,
  public.lead_tag_links, public.scoring_rules, public.ad_spend,
  public.admin_sessions, public.audit_log from anon, authenticated;
grant select, insert, update, delete on public.profiles to authenticated;
grant select, insert, update, delete on public.campaigns to authenticated;
grant select, insert, update, delete on public.landing_pages to authenticated;
grant select, insert, update, delete on public.landing_page_versions to authenticated;
grant select, insert, update, delete on public.form_schemas to authenticated;
grant select, insert, update, delete on public.form_schema_versions to authenticated;
grant select, update on public.leads to authenticated;
grant select, insert on public.lead_events to authenticated;
grant select, insert, update, delete on public.lead_notes to authenticated;
grant select, insert on public.lead_tags to authenticated;
grant select, insert, delete on public.lead_tag_links to authenticated;
grant select, insert, update, delete on public.scoring_rules to authenticated;
grant select, insert, update, delete on public.ad_spend to authenticated;
grant select on public.audit_log to authenticated;
grant all on public.profiles, public.campaigns, public.landing_pages,
  public.landing_page_versions, public.form_schemas, public.form_schema_versions,
  public.leads, public.lead_events, public.lead_notes, public.lead_tags,
  public.lead_tag_links, public.scoring_rules, public.ad_spend,
  public.admin_sessions, public.audit_log to service_role;

-- --- profiles: own row always; owner/administrator see and manage all. ---
drop policy if exists profiles_select on public.profiles;
create policy profiles_select on public.profiles for select to authenticated
  using (id = auth.uid()
    or public.current_profile_role() in ('owner', 'administrator'));

drop policy if exists profiles_insert on public.profiles;
create policy profiles_insert on public.profiles for insert to authenticated
  with check (public.current_profile_role() in ('owner', 'administrator'));

drop policy if exists profiles_update on public.profiles;
create policy profiles_update on public.profiles for update to authenticated
  -- A self-row condition also permits changing the role column. Until
  -- separate safe profile editing exists, staff profile writes belong
  -- exclusively to the owner/admin role-management path.
  using (public.current_profile_role() in ('owner', 'administrator'))
  with check (public.current_profile_role() in ('owner', 'administrator'));

-- --- campaigns: read for staff roles (media_buyer: own only); write for
-- owner / administrator / sales_manager, media_buyer own only; delete for
-- owner / administrator. ---
drop policy if exists campaigns_select on public.campaigns;
create policy campaigns_select on public.campaigns for select to authenticated
  using (public.current_profile_role() in ('owner', 'administrator', 'sales_manager', 'analyst')
    or (public.current_profile_role() = 'media_buyer' and created_by = auth.uid()));

drop policy if exists campaigns_insert on public.campaigns;
create policy campaigns_insert on public.campaigns for insert to authenticated
  with check (public.current_profile_role() in ('owner', 'administrator', 'media_buyer', 'sales_manager'));

drop policy if exists campaigns_update on public.campaigns;
create policy campaigns_update on public.campaigns for update to authenticated
  using (public.current_profile_role() in ('owner', 'administrator', 'sales_manager')
    or (public.current_profile_role() = 'media_buyer' and created_by = auth.uid()))
  with check (public.current_profile_role() in ('owner', 'administrator', 'sales_manager')
    or (public.current_profile_role() = 'media_buyer' and created_by = auth.uid()));

drop policy if exists campaigns_delete on public.campaigns;
create policy campaigns_delete on public.campaigns for delete to authenticated
  using (public.current_profile_role() in ('owner', 'administrator'));

-- --- landing_pages / form_schemas (+ versions): readable by staff roles,
-- writable by owner / administrator / media_buyer (own campaign only).
-- Ownership is resolved through the parent campaign. ---
drop policy if exists landing_pages_select on public.landing_pages;
create policy landing_pages_select on public.landing_pages for select to authenticated
  using (public.current_profile_role() in ('owner', 'administrator', 'sales_manager', 'analyst')
    or (public.current_profile_role() = 'media_buyer'
      and exists (select 1 from public.campaigns c where c.id = landing_pages.campaign_id and c.created_by = auth.uid())));

drop policy if exists landing_pages_write on public.landing_pages;
create policy landing_pages_write on public.landing_pages for all to authenticated
  using (public.current_profile_role() in ('owner', 'administrator')
    or (public.current_profile_role() = 'media_buyer'
      and exists (select 1 from public.campaigns c where c.id = landing_pages.campaign_id and c.created_by = auth.uid())))
  with check (public.current_profile_role() in ('owner', 'administrator')
    or (public.current_profile_role() = 'media_buyer'
      and exists (select 1 from public.campaigns c where c.id = landing_pages.campaign_id and c.created_by = auth.uid())));

drop policy if exists landing_page_versions_select on public.landing_page_versions;
create policy landing_page_versions_select on public.landing_page_versions for select to authenticated
  using (public.current_profile_role() in ('owner', 'administrator', 'sales_manager', 'analyst')
    or (public.current_profile_role() = 'media_buyer'
      and exists (select 1 from public.landing_pages lp
        join public.campaigns c on c.id = lp.campaign_id
        where lp.id = landing_page_versions.landing_page_id and c.created_by = auth.uid())));

drop policy if exists landing_page_versions_write on public.landing_page_versions;
create policy landing_page_versions_write on public.landing_page_versions for all to authenticated
  using (public.current_profile_role() in ('owner', 'administrator')
    or (public.current_profile_role() = 'media_buyer'
      and exists (select 1 from public.landing_pages lp
        join public.campaigns c on c.id = lp.campaign_id
        where lp.id = landing_page_versions.landing_page_id and c.created_by = auth.uid())))
  with check (public.current_profile_role() in ('owner', 'administrator')
    or (public.current_profile_role() = 'media_buyer'
      and exists (select 1 from public.landing_pages lp
        join public.campaigns c on c.id = lp.campaign_id
        where lp.id = landing_page_versions.landing_page_id and c.created_by = auth.uid())));

drop policy if exists form_schemas_select on public.form_schemas;
create policy form_schemas_select on public.form_schemas for select to authenticated
  using (public.current_profile_role() in ('owner', 'administrator', 'sales_manager', 'analyst')
    or (public.current_profile_role() = 'media_buyer'
      and exists (select 1 from public.campaigns c where c.id = form_schemas.campaign_id and c.created_by = auth.uid())));

drop policy if exists form_schemas_write on public.form_schemas;
create policy form_schemas_write on public.form_schemas for all to authenticated
  using (public.current_profile_role() in ('owner', 'administrator')
    or (public.current_profile_role() = 'media_buyer'
      and exists (select 1 from public.campaigns c where c.id = form_schemas.campaign_id and c.created_by = auth.uid())))
  with check (public.current_profile_role() in ('owner', 'administrator')
    or (public.current_profile_role() = 'media_buyer'
      and exists (select 1 from public.campaigns c where c.id = form_schemas.campaign_id and c.created_by = auth.uid())));

drop policy if exists form_schema_versions_select on public.form_schema_versions;
create policy form_schema_versions_select on public.form_schema_versions for select to authenticated
  using (public.current_profile_role() in ('owner', 'administrator', 'sales_manager', 'analyst')
    or (public.current_profile_role() = 'media_buyer'
      and exists (select 1 from public.form_schemas fs
        join public.campaigns c on c.id = fs.campaign_id
        where fs.id = form_schema_versions.form_schema_id and c.created_by = auth.uid())));

drop policy if exists form_schema_versions_write on public.form_schema_versions;
create policy form_schema_versions_write on public.form_schema_versions for all to authenticated
  using (public.current_profile_role() in ('owner', 'administrator')
    or (public.current_profile_role() = 'media_buyer'
      and exists (select 1 from public.form_schemas fs
        join public.campaigns c on c.id = fs.campaign_id
        where fs.id = form_schema_versions.form_schema_id and c.created_by = auth.uid())))
  with check (public.current_profile_role() in ('owner', 'administrator')
    or (public.current_profile_role() = 'media_buyer'
      and exists (select 1 from public.form_schemas fs
        join public.campaigns c on c.id = fs.campaign_id
        where fs.id = form_schema_versions.form_schema_id and c.created_by = auth.uid())));

-- --- leads: public submissions go through the API as service_role, so
-- authenticated never INSERTs leads. Read: owner / administrator /
-- sales_manager / analyst see all; media_buyer sees leads of campaigns
-- they created; sales_agent sees leads assigned to them. Update (status /
-- assignee / follow-up): owner / administrator / sales_manager, and
-- sales_agent for their own assigned leads. ---
drop policy if exists leads_select on public.leads;
create policy leads_select on public.leads for select to authenticated
  using (public.current_profile_role() in ('owner', 'administrator', 'sales_manager', 'analyst')
    or (public.current_profile_role() = 'media_buyer'
      and exists (select 1 from public.campaigns c where c.id = leads.campaign_id and c.created_by = auth.uid()))
    or (public.current_profile_role() = 'sales_agent' and assigned_to = auth.uid()));

drop policy if exists leads_update on public.leads;
create policy leads_update on public.leads for update to authenticated
  using (public.current_profile_role() in ('owner', 'administrator', 'sales_manager')
    or (public.current_profile_role() = 'sales_agent' and assigned_to = auth.uid()))
  with check (public.current_profile_role() in ('owner', 'administrator', 'sales_manager')
    or (public.current_profile_role() = 'sales_agent' and assigned_to = auth.uid()));

-- --- lead_events: append-only history; readable wherever the lead is
-- readable, writable by staff working the lead. ---
drop policy if exists lead_events_select on public.lead_events;
create policy lead_events_select on public.lead_events for select to authenticated
  using (exists (select 1 from public.leads l where l.id = lead_events.lead_id)
    and (public.current_profile_role() in ('owner', 'administrator', 'sales_manager', 'analyst')
      or (public.current_profile_role() = 'media_buyer'
        and exists (select 1 from public.leads l join public.campaigns c on c.id = l.campaign_id
          where l.id = lead_events.lead_id and c.created_by = auth.uid()))
      or (public.current_profile_role() = 'sales_agent'
        and exists (select 1 from public.leads l where l.id = lead_events.lead_id and l.assigned_to = auth.uid()))));

drop policy if exists lead_events_insert on public.lead_events;
create policy lead_events_insert on public.lead_events for insert to authenticated
  with check (public.current_profile_role() in ('owner', 'administrator', 'sales_manager', 'sales_agent'));

-- --- lead_notes: same visibility as the lead; authors and managers write. ---
drop policy if exists lead_notes_select on public.lead_notes;
create policy lead_notes_select on public.lead_notes for select to authenticated
  using (public.current_profile_role() in ('owner', 'administrator', 'sales_manager', 'analyst')
    or (public.current_profile_role() = 'media_buyer'
      and exists (select 1 from public.leads l join public.campaigns c on c.id = l.campaign_id
        where l.id = lead_notes.lead_id and c.created_by = auth.uid()))
    or (public.current_profile_role() = 'sales_agent'
      and exists (select 1 from public.leads l where l.id = lead_notes.lead_id and l.assigned_to = auth.uid())));

drop policy if exists lead_notes_write on public.lead_notes;
create policy lead_notes_write on public.lead_notes for all to authenticated
  using (public.current_profile_role() in ('owner', 'administrator', 'sales_manager')
    or (public.current_profile_role() = 'sales_agent'
      and exists (select 1 from public.leads l where l.id = lead_notes.lead_id and l.assigned_to = auth.uid()))
    or author = auth.uid())
  with check (public.current_profile_role() in ('owner', 'administrator', 'sales_manager')
    or (public.current_profile_role() = 'sales_agent'
      and exists (select 1 from public.leads l where l.id = lead_notes.lead_id and l.assigned_to = auth.uid()))
    or author = auth.uid());

-- --- lead_tags / lead_tag_links: readable by staff; tagging by staff
-- working leads. ---
drop policy if exists lead_tags_select on public.lead_tags;
create policy lead_tags_select on public.lead_tags for select to authenticated
  using (public.current_profile_role() in ('owner', 'administrator', 'media_buyer', 'sales_manager', 'sales_agent', 'analyst'));

drop policy if exists lead_tags_insert on public.lead_tags;
create policy lead_tags_insert on public.lead_tags for insert to authenticated
  with check (public.current_profile_role() in ('owner', 'administrator', 'sales_manager'));

drop policy if exists lead_tag_links_select on public.lead_tag_links;
create policy lead_tag_links_select on public.lead_tag_links for select to authenticated
  using (public.current_profile_role() in ('owner', 'administrator', 'media_buyer', 'sales_manager', 'sales_agent', 'analyst'));

drop policy if exists lead_tag_links_write on public.lead_tag_links;
create policy lead_tag_links_write on public.lead_tag_links for all to authenticated
  using (public.current_profile_role() in ('owner', 'administrator', 'sales_manager')
    or (public.current_profile_role() = 'sales_agent'
      and exists (select 1 from public.leads l where l.id = lead_tag_links.lead_id and l.assigned_to = auth.uid())))
  with check (public.current_profile_role() in ('owner', 'administrator', 'sales_manager')
    or (public.current_profile_role() = 'sales_agent'
      and exists (select 1 from public.leads l where l.id = lead_tag_links.lead_id and l.assigned_to = auth.uid())));

-- --- scoring_rules: readable by staff; writable by owner / administrator. ---
drop policy if exists scoring_rules_select on public.scoring_rules;
create policy scoring_rules_select on public.scoring_rules for select to authenticated
  using (public.current_profile_role() in ('owner', 'administrator', 'media_buyer', 'sales_manager', 'sales_agent', 'analyst'));

drop policy if exists scoring_rules_write on public.scoring_rules;
create policy scoring_rules_write on public.scoring_rules for all to authenticated
  using (public.current_profile_role() in ('owner', 'administrator'))
  with check (public.current_profile_role() in ('owner', 'administrator'));

-- --- ad_spend: readable by staff (media_buyer: own campaigns); writable
-- by owner / administrator / media_buyer (own campaigns). ---
drop policy if exists ad_spend_select on public.ad_spend;
create policy ad_spend_select on public.ad_spend for select to authenticated
  using (public.current_profile_role() in ('owner', 'administrator', 'sales_manager', 'analyst')
    or (public.current_profile_role() = 'media_buyer'
      and exists (select 1 from public.campaigns c where c.id = ad_spend.campaign_id and c.created_by = auth.uid())));

drop policy if exists ad_spend_write on public.ad_spend;
create policy ad_spend_write on public.ad_spend for all to authenticated
  using (public.current_profile_role() in ('owner', 'administrator')
    or (public.current_profile_role() = 'media_buyer'
      and exists (select 1 from public.campaigns c where c.id = ad_spend.campaign_id and c.created_by = auth.uid())))
  with check (public.current_profile_role() in ('owner', 'administrator')
    or (public.current_profile_role() = 'media_buyer'
      and exists (select 1 from public.campaigns c where c.id = ad_spend.campaign_id and c.created_by = auth.uid())));

-- --- admin_sessions: service_role only. No authenticated policies. ---
-- --- audit_log: readable by owner / administrator / analyst; rows are
-- written by the API as service_role only. ---
drop policy if exists audit_log_select on public.audit_log;
create policy audit_log_select on public.audit_log for select to authenticated
  using (public.current_profile_role() in ('owner', 'administrator', 'analyst'));

commit;
