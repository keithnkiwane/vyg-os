-- VYG OS database schema for Supabase (free plan).
-- Safe to run more than once. Run it in Supabase: SQL Editor -> New query -> paste -> Run,
-- or let the "Setup Supabase" GitHub Action run it for you.

create extension if not exists pgcrypto;

-- ---------- Access lists ----------
create table if not exists public.admins (
  email text primary key check (email = lower(email))
);

create table if not exists public.leaders (
  email text primary key check (email = lower(email)),
  name text not null default '',
  added_by text not null default '',
  added_at timestamptz not null default now()
);

create or replace function public.my_email() returns text
language sql stable set search_path = public as $$
  select lower(coalesce(auth.jwt() ->> 'email', ''))
$$;

create or replace function public.is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.admins a where a.email = public.my_email())
$$;

create or replace function public.is_leader() returns boolean
language sql stable security definer set search_path = public as $$
  select public.is_admin()
      or exists (select 1 from public.leaders l where l.email = public.my_email())
$$;

create or replace function public.my_role() returns text
language sql stable security definer set search_path = public as $$
  select case when public.is_admin() then 'admin'
              when public.is_leader() then 'leader'
              else null end
$$;

-- ---------- Data ----------
create table if not exists public.members (
  id uuid primary key default gen_random_uuid(),
  full_name text not null check (length(trim(full_name)) > 0),
  phone text not null default '',
  dob date,
  gender text not null default '',
  guardian_name text not null default '',
  guardian_phone text not null default '',
  address text not null default '',
  join_date date not null default current_date,
  pattern text not null default 'unknown',
  status text not null default 'active' check (status in ('active', 'visitor', 'inactive')),
  notes text not null default '',
  files jsonb not null default '[]'::jsonb,
  follow_ups jsonb not null default '[]'::jsonb,
  source text not null default 'manual',
  created_at timestamptz not null default now(),
  created_by text not null default public.my_email(),
  updated_at timestamptz,
  updated_by text
);

create table if not exists public.attendance (
  date date primary key,
  present uuid[] not null default '{}',
  updated_at timestamptz not null default now(),
  updated_by text not null default public.my_email()
);

-- Timetable: no personal data, readable by anyone with the link.
create table if not exists public.events (
  id uuid primary key default gen_random_uuid(),
  date date not null,
  time text not null default '',
  title text not null check (length(trim(title)) > 0),
  details text not null default ''
);

-- When a member is deleted, take them off every attendance list.
create or replace function public.remove_member_from_attendance() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  update public.attendance set present = array_remove(present, old.id) where old.id = any(present);
  return old;
end $$;

drop trigger if exists members_cleanup on public.members;
create trigger members_cleanup after delete on public.members
for each row execute function public.remove_member_from_attendance();

-- Keep-alive ping used by the scheduled GitHub Action (free projects pause after 7 idle days).
create table if not exists public.heartbeat (id int primary key, at timestamptz not null);
create or replace function public.keepalive() returns timestamptz
language sql security definer set search_path = public as $$
  insert into public.heartbeat (id, at) values (1, now())
  on conflict (id) do update set at = excluded.at
  returning at
$$;

-- ---------- Row level security ----------
alter table public.admins enable row level security;
alter table public.leaders enable row level security;
alter table public.members enable row level security;
alter table public.attendance enable row level security;
alter table public.events enable row level security;
alter table public.heartbeat enable row level security;

drop policy if exists admins_read on public.admins;
create policy admins_read on public.admins for select to authenticated using (public.is_admin());

drop policy if exists leaders_admin_all on public.leaders;
create policy leaders_admin_all on public.leaders for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

drop policy if exists members_leader_all on public.members;
create policy members_leader_all on public.members for all to authenticated
  using (public.is_leader()) with check (public.is_leader());

drop policy if exists attendance_leader_all on public.attendance;
create policy attendance_leader_all on public.attendance for all to authenticated
  using (public.is_leader()) with check (public.is_leader());

drop policy if exists events_public_read on public.events;
create policy events_public_read on public.events for select to anon, authenticated using (true);
drop policy if exists events_leader_write on public.events;
create policy events_leader_write on public.events for insert to authenticated with check (public.is_leader());
drop policy if exists events_leader_update on public.events;
create policy events_leader_update on public.events for update to authenticated
  using (public.is_leader()) with check (public.is_leader());
drop policy if exists events_leader_delete on public.events;
create policy events_leader_delete on public.events for delete to authenticated using (public.is_leader());

-- Table privileges (Supabase usually grants these by default; explicit here to be safe).
grant usage on schema public to anon, authenticated;
grant select, insert, update, delete on public.members, public.attendance, public.events, public.leaders to authenticated;
grant select on public.admins to authenticated;
grant select on public.events to anon;

-- Signed-out visitors get no table access at all except the public timetable.
revoke all on public.members, public.attendance, public.leaders, public.admins from anon;
revoke execute on function public.my_role(), public.is_admin(), public.is_leader() from anon, public;
revoke execute on function public.remove_member_from_attendance() from anon, authenticated, public;
grant execute on function public.my_role(), public.is_admin(), public.is_leader() to authenticated;

-- heartbeat: no direct access; only through keepalive().
revoke all on public.heartbeat from anon, authenticated;
grant execute on function public.keepalive() to anon, authenticated;
grant execute on function public.my_role() to authenticated;

-- ---------- Private file storage for membership forms ----------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('forms', 'forms', false, 10485760, array['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif', 'application/pdf'])
on conflict (id) do update set public = false,
  file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists forms_leader_read on storage.objects;
create policy forms_leader_read on storage.objects for select to authenticated
  using (bucket_id = 'forms' and public.is_leader());
drop policy if exists forms_leader_insert on storage.objects;
create policy forms_leader_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'forms' and public.is_leader());
drop policy if exists forms_leader_delete on storage.objects;
create policy forms_leader_delete on storage.objects for delete to authenticated
  using (bucket_id = 'forms' and public.is_leader());


-- ---------- Only listed emails can get an account ----------
-- Even if public sign-up is left on in the dashboard, Supabase Auth refuses to create
-- a user whose email is not an admin or a leader.
create or replace function public.only_listed_emails() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from public.admins a where a.email = lower(new.email))
     and not exists (select 1 from public.leaders l where l.email = lower(new.email)) then
    raise exception 'Sign-up is closed. Ask the VYG OS admin for an account.';
  end if;
  return new;
end $$;

drop trigger if exists vyg_only_listed_emails on auth.users;
create trigger vyg_only_listed_emails before insert on auth.users
for each row execute function public.only_listed_emails();
revoke execute on function public.only_listed_emails() from anon, authenticated, public;

-- ---------- Admin ----------
-- The admin's sign-in email. scripts/setup.sh fills this in from the ADMIN_EMAIL setting.
-- If you paste this file into the SQL Editor by hand, replace the placeholder first.
do $$
begin
  if '__ADMIN_EMAIL__' not like '\_\_%' then
    insert into public.admins (email) values (lower('__ADMIN_EMAIL__')) on conflict do nothing;
  end if;
end $$;
