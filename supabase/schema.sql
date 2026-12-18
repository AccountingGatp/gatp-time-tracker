begin;
-- =====================================================================
--  GATP Time Tracker — Supabase schema
--  Run this whole file once in Supabase: SQL Editor → New query → Run.
--  Safe to re-run: it creates things only if they are missing.
-- =====================================================================

-- ---------- Settings (one row) ---------------------------------------
create table if not exists public.settings (
  id                      int primary key default 1 check (id = 1),
  screenshot_interval_min int  not null default 10,   -- one screenshot at a random moment in each block
  screenshots_enabled     bool not null default true,
  blur_screenshots        bool not null default false,
  idle_minutes            int  not null default 5,    -- ask "keep or discard idle time?" after this many idle minutes
  screenshot_keep_days    int  not null default 30,
  company_name            text not null default 'GATP Solutions'
);
insert into public.settings (id) values (1) on conflict do nothing;

-- ---------- Who is allowed to sign up --------------------------------
-- Only emails listed here can create an account in the tracker.
create table if not exists public.allowed_emails (
  email      text primary key,
  full_name  text,
  role       text not null default 'member' check (role in ('admin','manager','member')),
  added_at   timestamptz not null default now()
);

-- ---------- People ----------------------------------------------------
create table if not exists public.profiles (
  id          uuid primary key references auth.users(id) on delete cascade,
  email       text not null,
  full_name   text,
  role        text not null default 'member' check (role in ('admin','manager','member')),
  active      bool not null default true,
  created_at  timestamptz not null default now()
);

-- ---------- Clients and tasks ----------------------------------------
create table if not exists public.clients (
  id          bigint generated always as identity primary key,
  name        text not null unique,
  active      bool not null default true,
  created_at  timestamptz not null default now()
);

-- A task with client_id = null is a general task usable for every client
create table if not exists public.tasks (
  id          bigint generated always as identity primary key,
  client_id   bigint references public.clients(id) on delete cascade,
  name        text not null,
  active      bool not null default true,
  created_at  timestamptz not null default now(),
  unique nulls not distinct (client_id, name)
);

-- ---------- Time entries ---------------------------------------------
create table if not exists public.time_entries (
  id            uuid primary key default gen_random_uuid(),   -- created by the tracker so it works offline
  user_id       uuid not null references public.profiles(id) on delete cascade default auth.uid(),
  client_id     bigint references public.clients(id) on delete set null,
  task_id       bigint references public.tasks(id) on delete set null,
  started_at    timestamptz not null,
  ended_at      timestamptz,                 -- null while the timer is running
  last_seen_at  timestamptz,                 -- heartbeat from the tracker (every minute)
  note          text,
  source        text not null default 'tracker' check (source in ('tracker','manual')),
  created_at    timestamptz not null default now(),
  check (ended_at is null or ended_at >= started_at)
);
create index if not exists time_entries_user_start on public.time_entries (user_id, started_at);
create index if not exists time_entries_start      on public.time_entries (started_at);

-- ---------- Activity, one row per person per 10-minute block ----------
create table if not exists public.activity_slots (
  id              bigint generated always as identity primary key,
  user_id         uuid not null references public.profiles(id) on delete cascade default auth.uid(),
  time_entry_id   uuid not null references public.time_entries(id) on delete cascade,
  slot_start      timestamptz not null,
  tracked_seconds int not null default 0,
  active_seconds  int not null default 0,     -- seconds with any keyboard or mouse input
  activity_pct    int generated always as (
                    case when tracked_seconds > 0
                         then least(100, round(100.0 * active_seconds / tracked_seconds))::int
                         else 0 end) stored,
  unique (time_entry_id, slot_start)
);
create index if not exists activity_slots_user_slot on public.activity_slots (user_id, slot_start);

-- ---------- Apps and websites used ------------------------------------
create table if not exists public.app_usage (
  id             bigint generated always as identity primary key,
  user_id        uuid not null references public.profiles(id) on delete cascade default auth.uid(),
  time_entry_id  uuid not null references public.time_entries(id) on delete cascade,
  slot_start     timestamptz not null,
  app_name       text not null,
  window_title   text,
  url            text,
  seconds        int not null default 0
);
create index if not exists app_usage_user_slot on public.app_usage (user_id, slot_start);

-- ---------- Screenshots -----------------------------------------------
create table if not exists public.screenshots (
  id             uuid primary key default gen_random_uuid(),
  user_id        uuid not null references public.profiles(id) on delete cascade default auth.uid(),
  time_entry_id  uuid references public.time_entries(id) on delete cascade,
  taken_at       timestamptz not null,
  storage_path   text,                 -- null once the file is deleted
  screen_index   int not null default 0,
  activity_pct   int,
  app_name       text,
  deleted_by_user bool not null default false
);
create index if not exists screenshots_user_taken on public.screenshots (user_id, taken_at);

-- v1.1: additive tracking configuration and idempotent app events.
alter table public.settings add column if not exists screenshot_frequency int not null default 2 check (screenshot_frequency between 0 and 3);
alter table public.settings add column if not exists notify_screenshots bool not null default true;
alter table public.settings add column if not exists capture_all_monitors bool not null default true;
alter table public.settings add column if not exists app_usage_enabled bool not null default false;
alter table public.settings add column if not exists website_usage_enabled bool not null default false;
-- NULL means inherit company settings.
alter table public.profiles add column if not exists screenshot_frequency int check (screenshot_frequency between 0 and 3);
alter table public.profiles add column if not exists blur_screenshots bool;
alter table public.profiles add column if not exists notify_screenshots bool;
alter table public.profiles add column if not exists capture_all_monitors bool;
alter table public.profiles add column if not exists app_usage_enabled bool;
alter table public.profiles add column if not exists website_usage_enabled bool;
alter table public.profiles add column if not exists idle_minutes int check (idle_minutes between 1 and 60);
alter table public.app_usage add column if not exists event_id uuid default gen_random_uuid();
create unique index if not exists app_usage_event_id on public.app_usage(event_id);

create schema if not exists private;
revoke all on schema private from public;
grant usage on schema private to authenticated;
create or replace function private.is_active() returns bool
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.profiles where id = (select auth.uid()) and active)
$$;
create or replace function private.can_manage() returns bool
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.profiles where id = (select auth.uid()) and active and role in ('admin','manager'))
$$;
create or replace function private.is_admin() returns bool
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.profiles where id = (select auth.uid()) and active and role = 'admin')
$$;
revoke all on function private.is_active(), private.can_manage(), private.is_admin() from public;
grant execute on function private.is_active(), private.can_manage(), private.is_admin() to authenticated;

-- =====================================================================
--  Helper functions
-- =====================================================================
-- Compatibility helper for existing installations: true only for administrators.
create or replace function public.is_admin()
returns bool language sql stable security invoker set search_path = '' as $$
  select private.is_admin();
$$;
revoke execute on function public.is_admin() from public, anon;
grant execute on function public.is_admin() to authenticated;

-- New sign-ups: only allowed emails, and copy name/role into profiles
create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = '' as $$
declare a public.allowed_emails;
begin
  select * into a from public.allowed_emails where lower(email) = lower(new.email);
  if not found then
    raise exception 'This email has not been invited. Ask your manager to add it in the dashboard.';
  end if;
  insert into public.profiles (id, email, full_name, role)
  values (new.id, lower(new.email), coalesce(a.full_name, split_part(new.email,'@',1)), a.role)
  on conflict (id) do nothing;
  return new;
end $$;
revoke execute on function public.handle_new_user() from public, anon, authenticated;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users for each row execute function public.handle_new_user();

-- Members may only change the end time, heartbeat and note of their own entries
create or replace function public.guard_time_entry_update()
returns trigger language plpgsql set search_path = '' as $
begin
  if private.is_admin() then return new; end if;
  if new.user_id <> old.user_id or new.started_at <> old.started_at
     or new.client_id is distinct from old.client_id or new.task_id is distinct from old.task_id
     or new.source <> old.source then
    raise exception 'Only a manager can change this entry';
  end if;
  if old.ended_at is not null and new.ended_at is distinct from old.ended_at then
    raise exception 'A finished entry can only be changed by a manager';
  end if;
  return new;
end $$;
drop trigger if exists guard_time_entry_update on public.time_entries;
create trigger guard_time_entry_update before update on public.time_entries
  for each row execute function public.guard_time_entry_update();

-- =====================================================================
--  Report view (respects the security rules of the person asking)
-- =====================================================================
create or replace view public.v_time_entries with (security_invoker = true) as
select e.id, e.user_id, p.full_name, p.email,
       e.client_id, c.name as client_name,
       e.task_id,   t.name as task_name,
       e.started_at,
       e.ended_at,
       coalesce(e.ended_at, greatest(e.last_seen_at, e.started_at)) as effective_end,
       extract(epoch from coalesce(e.ended_at, greatest(e.last_seen_at, e.started_at)) - e.started_at)::int as seconds,
       e.ended_at is null and e.last_seen_at > now() - interval '3 minutes' as is_running,
       e.note, e.source,
       (select case when sum(x.tracked) > 0
                    then round(100.0 * sum(least(x.active, x.tracked)) / sum(x.tracked))::int end
          from (
            select s.active_seconds as active,
              greatest(0, least(s.tracked_seconds, extract(epoch from
                least(coalesce(e.ended_at, greatest(e.last_seen_at, e.started_at)), s.slot_start + interval '10 minutes')
                - greatest(e.started_at, s.slot_start))::int)) as tracked
            from public.activity_slots s where s.time_entry_id = e.id
          ) x) as activity_pct
from public.time_entries e
join public.profiles p on p.id = e.user_id
left join public.clients c on c.id = e.client_id
left join public.tasks   t on t.id = e.task_id;

-- Apps & websites summary, added up on the server (respects security rules)
create or replace function public.app_usage_summary(p_from timestamptz, p_to timestamptz, p_user uuid default null)
returns table (user_id uuid, app_name text, window_title text, url text, seconds bigint)
language sql stable security invoker set search_path = public as $$
  select a.user_id, a.app_name, a.window_title, a.url, sum(a.seconds)::bigint
  from public.app_usage a
  where a.slot_start >= p_from and a.slot_start < p_to
    and (p_user is null or a.user_id = p_user)
  group by 1, 2, 3, 4
  order by 5 desc
  limit 3000;
$$;

-- =====================================================================
--  Row level security
--  Members: see and add their own data.  Admins/managers: see everything.
-- =====================================================================
alter table public.settings       enable row level security;
alter table public.allowed_emails enable row level security;
alter table public.profiles       enable row level security;
alter table public.clients        enable row level security;
alter table public.tasks          enable row level security;
alter table public.time_entries   enable row level security;
alter table public.activity_slots enable row level security;
alter table public.app_usage      enable row level security;
alter table public.screenshots    enable row level security;

-- Replace only app-owned policies. Do not remove unrelated custom policies.
drop policy if exists settings_read on public.settings;
drop policy if exists settings_admin on public.settings;
drop policy if exists allowed_admin on public.allowed_emails;
drop policy if exists profiles_read_self on public.profiles;
drop policy if exists profiles_admin_upd on public.profiles;
drop policy if exists clients_read on public.clients;
drop policy if exists clients_admin on public.clients;
drop policy if exists tasks_read on public.tasks;
drop policy if exists tasks_admin on public.tasks;
drop policy if exists te_read on public.time_entries;
drop policy if exists te_insert on public.time_entries;
drop policy if exists te_update on public.time_entries;
drop policy if exists te_delete on public.time_entries;
drop policy if exists as_read on public.activity_slots;
drop policy if exists as_insert on public.activity_slots;
drop policy if exists as_update on public.activity_slots;
drop policy if exists au_read on public.app_usage;
drop policy if exists au_insert on public.app_usage;
drop policy if exists ss_read on public.screenshots;
drop policy if exists ss_insert on public.screenshots;
drop policy if exists ss_update on public.screenshots;
drop policy if exists ss_delete on public.screenshots;

-- Explicit Data API privileges: authenticated users only; RLS below limits rows.
revoke all on public.settings, public.allowed_emails, public.profiles, public.clients, public.tasks,
  public.time_entries, public.activity_slots, public.app_usage, public.screenshots, public.v_time_entries from anon;
grant select, update on public.settings, public.profiles to authenticated;
grant select, insert, update, delete on public.allowed_emails, public.clients, public.tasks, public.time_entries, public.screenshots to authenticated;
grant select, insert, update on public.activity_slots to authenticated;
grant select, insert on public.app_usage to authenticated;
grant select on public.v_time_entries to authenticated;
grant usage, select on sequence public.clients_id_seq, public.tasks_id_seq, public.activity_slots_id_seq, public.app_usage_id_seq to authenticated;
revoke execute on function public.app_usage_summary(timestamptz,timestamptz,uuid) from public, anon;
grant execute on function public.app_usage_summary(timestamptz,timestamptz,uuid) to authenticated;

-- settings: active signed-in employees read; only administrators change
create policy settings_read  on public.settings for select to authenticated using (private.is_active());
create policy settings_admin on public.settings for update to authenticated using (private.is_admin()) with check (private.is_admin());

-- allowed emails: admins only
create policy allowed_admin on public.allowed_emails for all to authenticated
  using (private.is_admin()) with check (private.is_admin());

-- profiles
create policy profiles_read_self  on public.profiles for select to authenticated using (id = auth.uid() or private.can_manage());
create policy profiles_admin_upd  on public.profiles for update to authenticated using (private.is_admin()) with check (private.is_admin());

-- clients / tasks: everyone reads, admins manage
create policy clients_read  on public.clients for select to authenticated using (private.is_active());
create policy clients_admin on public.clients for all    to authenticated using (private.is_admin()) with check (private.is_admin());
create policy tasks_read    on public.tasks   for select to authenticated using (private.is_active());
create policy tasks_admin   on public.tasks   for all    to authenticated using (private.is_admin()) with check (private.is_admin());

-- time entries
create policy te_read   on public.time_entries for select to authenticated using ((user_id = auth.uid() and private.is_active()) or private.can_manage());
create policy te_insert on public.time_entries for insert to authenticated
  with check ((user_id = auth.uid() and private.is_active() and source = 'tracker') or private.is_admin());
create policy te_update on public.time_entries for update to authenticated
  using ((user_id = auth.uid() and private.is_active()) or private.is_admin()) with check ((user_id = auth.uid() and private.is_active()) or private.is_admin());
create policy te_delete on public.time_entries for delete to authenticated using (private.is_admin());

-- activity + app usage: own rows insert/update, admins read all
create policy as_read   on public.activity_slots for select to authenticated using ((user_id = auth.uid() and private.is_active()) or private.can_manage());
create policy as_insert on public.activity_slots for insert to authenticated with check (user_id = auth.uid() and private.is_active() and exists (select 1 from public.time_entries e where e.id = time_entry_id and e.user_id = auth.uid()));
create policy as_update on public.activity_slots for update to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid() and private.is_active() and exists (select 1 from public.time_entries e where e.id = time_entry_id and e.user_id = auth.uid()));
create policy au_read   on public.app_usage for select to authenticated using ((user_id = auth.uid() and private.is_active()) or private.can_manage());
create policy au_insert on public.app_usage for insert to authenticated with check (user_id = auth.uid() and private.is_active() and exists (select 1 from public.time_entries e where e.id = time_entry_id and e.user_id = auth.uid()));

-- screenshots: own insert; member may mark own as deleted; admins read all and clean up
create policy ss_read   on public.screenshots for select to authenticated using ((user_id = auth.uid() and private.is_active()) or private.can_manage());
create policy ss_insert on public.screenshots for insert to authenticated with check (user_id = auth.uid() and private.is_active() and exists (select 1 from public.time_entries e where e.id = time_entry_id and e.user_id = auth.uid()) and (storage_path is null or split_part(storage_path, '/', 1) = auth.uid()::text));
create policy ss_update on public.screenshots for update to authenticated using ((user_id = auth.uid() and private.is_active()) or private.is_admin())
  with check ((user_id = auth.uid() and private.is_active()) or private.is_admin());
create policy ss_delete on public.screenshots for delete to authenticated using (private.is_admin());

create or replace function public.guard_screenshot_update() returns trigger
language plpgsql set search_path = '' as $$
begin
  if private.is_admin() then return new; end if;
  if (to_jsonb(new) - 'storage_path' - 'deleted_by_user') is distinct from
     (to_jsonb(old) - 'storage_path' - 'deleted_by_user')
     or new.storage_path is not null or not new.deleted_by_user then
    raise exception 'Members may only mark their own screenshot as deleted';
  end if;
  return new;
end $$;
drop trigger if exists guard_screenshot_update on public.screenshots;
create trigger guard_screenshot_update before update on public.screenshots
  for each row execute function public.guard_screenshot_update();

-- =====================================================================
--  Screenshot storage bucket (private). Files live at <user id>/<date>/<file>.jpg
-- =====================================================================
insert into storage.buckets (id, name, public)
values ('screenshots', 'screenshots', false)
on conflict (id) do update set public = false;

drop policy if exists "screenshots upload own"  on storage.objects;
drop policy if exists "screenshots retry own" on storage.objects;
drop policy if exists "screenshots read"        on storage.objects;
drop policy if exists "screenshots delete"      on storage.objects;

create policy "screenshots upload own" on storage.objects for insert to authenticated
  with check (bucket_id = 'screenshots' and private.is_active() and (storage.foldername(name))[1] = auth.uid()::text);
create policy "screenshots retry own" on storage.objects for update to authenticated
  using (bucket_id = 'screenshots' and private.is_active() and (storage.foldername(name))[1] = auth.uid()::text)
  with check (bucket_id = 'screenshots' and private.is_active() and (storage.foldername(name))[1] = auth.uid()::text);
create policy "screenshots read" on storage.objects for select to authenticated
  using (bucket_id = 'screenshots' and (((storage.foldername(name))[1] = auth.uid()::text and private.is_active()) or private.can_manage()));
create policy "screenshots delete" on storage.objects for delete to authenticated
  using (bucket_id = 'screenshots' and (((storage.foldername(name))[1] = auth.uid()::text and private.is_active()) or private.is_admin()));

-- =====================================================================
--  Starter data (edit or delete in the dashboard later)
-- =====================================================================
insert into public.tasks (client_id, name)
select null, x from unnest(array['Bookkeeping','Bank reconciliation','GL review','Payroll entries',
                                 'Financial statements','Client communication','Internal / admin']) x
on conflict do nothing;

commit;
