-- Keep the role helper usable by RLS while removing it from the exposed API.
-- This touches only One Way objects created by the shared bootstrap.
do $guard$ begin
  if exists(select 1 from pg_namespace where nspname='one_way_private') then
    raise exception 'Private schema already exists; inspect before applying';
  end if;
end $guard$;

create schema one_way_private;
revoke all on schema one_way_private from public, anon;
grant usage on schema one_way_private to authenticated, service_role;

create function one_way_private.current_profile_role()
returns text language sql stable security definer set search_path = ''
as $$ select role from public.profiles where id = (select auth.uid()); $$;
revoke all on function one_way_private.current_profile_role() from public, anon;
grant execute on function one_way_private.current_profile_role() to authenticated, service_role;

do $policies$
declare p record; statement text;
begin
  for p in select * from pg_policies where schemaname='public'
    and (qual like '%current_profile_role%' or with_check like '%current_profile_role%')
  loop
    statement := format('alter policy %I on %I.%I', p.policyname, p.schemaname, p.tablename);
    if p.qual is not null then
      statement := statement || ' using (' || regexp_replace(p.qual, '(public\.)?current_profile_role\(\)', 'one_way_private.current_profile_role()', 'g') || ')';
    end if;
    if p.with_check is not null then
      statement := statement || ' with check (' || regexp_replace(p.with_check, '(public\.)?current_profile_role\(\)', 'one_way_private.current_profile_role()', 'g') || ')';
    end if;
    execute statement;
  end loop;
end $policies$;

drop function public.current_profile_role();
