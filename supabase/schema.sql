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

-- v1.2: see also the standalone migration for currently deployed projects.
-- Verified company-email onboarding; existing users and historical data untouched.
begin;

create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.email is null or lower(new.email) !~ '^[^@[:space:]]+@gatpsolutions[.]com$' then
    if tg_op = 'INSERT' or (tg_op = 'UPDATE' and new.email is distinct from old.email) then
      raise exception 'Use a GATP Solutions work email.';
    end if;
    return new;
  end if;
  if new.email_confirmed_at is not null then
    insert into public.profiles (id, email, full_name, role)
    values (new.id, lower(new.email), split_part(lower(new.email),'@',1), 'member')
    on conflict (id) do nothing; -- Never reset roles or reactivate disabled accounts.
  end if;
  return new;
end $$;
revoke execute on function public.handle_new_user() from public, anon, authenticated;
drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
after insert or update of email_confirmed_at, email on auth.users
for each row execute function public.handle_new_user();

-- Backfill only confirmed company accounts, never overwrite existing roles or status.
insert into public.profiles (id,email,full_name,role)
select id,lower(email),split_part(lower(email),'@',1),'member' from auth.users
where email_confirmed_at is not null and lower(email) ~ '^[^@[:space:]]+@gatpsolutions[.]com$'
on conflict (id) do nothing;

-- Admin changes are recorded with original values, actor and a required reason.
alter table public.time_entries add column if not exists correction_reason text;
create table if not exists public.time_entry_audit (
  id bigint generated always as identity primary key,
  entry_id uuid not null,
  user_id uuid not null,
  actor_id uuid not null,
  action text not null check (action in ('manual_add','correction','delete')),
  reason text,
  before_values jsonb,
  after_values jsonb,
  changed_at timestamptz not null default now()
);
alter table public.time_entry_audit enable row level security;
revoke all on public.time_entry_audit from anon, authenticated;
grant select on public.time_entry_audit to authenticated;
drop policy if exists time_audit_admin_read on public.time_entry_audit;
create policy time_audit_admin_read on public.time_entry_audit for select to authenticated using (private.is_admin());

create or replace function private.audit_time_change()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is not null and private.is_admin() then
    if tg_op = 'INSERT' and new.source = 'manual' then
      insert into public.time_entry_audit(entry_id,user_id,actor_id,action,reason,after_values)
      values(new.id,new.user_id,auth.uid(),'manual_add',new.correction_reason,to_jsonb(new));
    elsif tg_op = 'UPDATE' and new is distinct from old then
      -- Normal tracker heartbeats and stops from administrators also use the tracker.
      if new.correction_reason is not null and
         (new.correction_reason is distinct from old.correction_reason or new.started_at is distinct from old.started_at or new.ended_at is distinct from old.ended_at) then
        insert into public.time_entry_audit(entry_id,user_id,actor_id,action,reason,before_values,after_values)
        values(new.id,new.user_id,auth.uid(),'correction',new.correction_reason,to_jsonb(old),to_jsonb(new));
      end if;
    elsif tg_op = 'DELETE' then
      insert into public.time_entry_audit(entry_id,user_id,actor_id,action,reason,before_values)
      values(old.id,old.user_id,auth.uid(),'delete',old.correction_reason,to_jsonb(old));
    end if;
  end if;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end $$;
revoke all on function private.audit_time_change() from public, anon, authenticated;
drop trigger if exists audit_time_change on public.time_entries;
create trigger audit_time_change after insert or update or delete on public.time_entries
for each row execute function private.audit_time_change();

create or replace function private.validate_manual_time()
returns trigger language plpgsql set search_path = '' as $$
begin
  if private.is_admin() and
    ((tg_op = 'INSERT' and new.source = 'manual') or
     (tg_op = 'UPDATE' and new.correction_reason is not null and
      (new.started_at is distinct from old.started_at or new.ended_at is distinct from old.ended_at))) then
    if new.ended_at is null or (new.ended_at <= new.started_at and new.correction_reason <> 'Account deactivated by administrator') or nullif(btrim(new.correction_reason),'') is null then
      raise exception 'Valid start and end times and a correction reason are required.';
    end if;
    if new.correction_reason <> 'Account deactivated by administrator' and exists (
      select 1 from public.time_entries e where e.user_id=new.user_id and e.id<>new.id and
        e.started_at < new.ended_at and coalesce(e.ended_at,greatest(e.started_at,e.last_seen_at)) > new.started_at
    ) then raise exception 'This time overlaps an existing entry for this employee.'; end if;
  end if;
  return new;
end $$;
revoke all on function private.validate_manual_time() from public, anon, authenticated;
drop trigger if exists validate_manual_time on public.time_entries;
create trigger validate_manual_time before insert or update on public.time_entries
for each row execute function private.validate_manual_time();

-- A member can submit a running timer and its automatic updates. Finished
-- records, notes, project/task, owner and administrative corrections are immutable.
create or replace function public.guard_time_entry_update()
returns trigger language plpgsql set search_path = '' as $$
begin
  if private.is_admin() then
    if (new.started_at is distinct from old.started_at or
        (old.ended_at is not null and new.ended_at is distinct from old.ended_at) or
        new.correction_reason is distinct from old.correction_reason) and
        coalesce(length(btrim(new.correction_reason)),0) = 0 then
      raise exception 'Enter a reason for the time correction.';
    end if;
    return new;
  end if;
  if (to_jsonb(new) - 'ended_at' - 'last_seen_at') is distinct from
     (to_jsonb(old) - 'ended_at' - 'last_seen_at') then
    raise exception 'Only an administrator can edit recorded time.';
  end if;
  if old.ended_at is not null and new is distinct from old then
    raise exception 'A finished entry can only be changed by an administrator.';
  end if;
  return new;
end $$;

-- New tracker events must start open, not masquerade as manual adjustments.
drop policy if exists te_insert on public.time_entries;
create policy te_insert on public.time_entries for insert to authenticated
with check (private.is_admin() or (user_id = auth.uid() and private.is_active()
  and source = 'tracker' and ended_at is null and correction_reason is null));

-- Automatic activity may be finalized before its timer closes; afterwards
-- identical retries are safe but changes and additional slots are blocked.
create or replace function private.guard_activity_slot()
returns trigger language plpgsql set search_path = '' as $$
declare closed boolean;
begin
  if private.is_admin() then return new; end if;
  if new.tracked_seconds not between 0 and 600 or new.active_seconds not between 0 and new.tracked_seconds then
    raise exception 'Invalid activity values.';
  end if;
  select ended_at is not null into closed from public.time_entries where id=new.time_entry_id;
  if tg_op = 'UPDATE' then
    if (new.user_id,new.time_entry_id,new.slot_start) is distinct from (old.user_id,old.time_entry_id,old.slot_start) then
      raise exception 'Activity ownership and time slot cannot be edited.';
    end if;
    if closed and (new.tracked_seconds,new.active_seconds) is distinct from (old.tracked_seconds,old.active_seconds) then
      raise exception 'Finished activity is read-only.';
    end if;
  elsif closed and not exists (select 1 from public.activity_slots where time_entry_id=new.time_entry_id and slot_start=new.slot_start) then
    raise exception 'Finished activity is read-only.';
  end if;
  return new;
end $$;
revoke all on function private.guard_activity_slot() from public, anon, authenticated;
drop trigger if exists guard_activity_slot on public.activity_slots;
create trigger guard_activity_slot before insert or update on public.activity_slots
for each row execute function private.guard_activity_slot();

drop policy if exists au_insert on public.app_usage;
create policy au_insert on public.app_usage for insert to authenticated with check
(user_id=auth.uid() and private.is_active() and exists
 (select 1 from public.time_entries e where e.id=time_entry_id and e.user_id=auth.uid()
 and (e.ended_at is null or exists(select 1 from public.app_usage a where a.event_id=app_usage.event_id))));
-- Screenshots can be captured and viewed, but not replaced or removed by employees.
drop policy if exists ss_update on public.screenshots;
create policy ss_update on public.screenshots for update to authenticated
using (private.is_admin()) with check (private.is_admin());
drop policy if exists ss_insert on public.screenshots;
create policy ss_insert on public.screenshots for insert to authenticated with check
(user_id = auth.uid() and private.is_active() and not deleted_by_user
 and storage_path is not null and split_part(storage_path,'/',1)=auth.uid()::text
 and exists(select 1 from public.time_entries e where e.id=time_entry_id and e.user_id=auth.uid()
 and (e.ended_at is null or exists(select 1 from public.screenshots existing where existing.id=screenshots.id))));
drop policy if exists "screenshots retry own" on storage.objects;
drop policy if exists "screenshots delete" on storage.objects;
create policy "screenshots delete" on storage.objects for delete to authenticated
using (bucket_id='screenshots' and private.is_admin());

-- Close all running entries when an admin disables an account. Access is
-- immediately denied by existing active-profile RLS checks, including old JWTs.
create or replace function private.close_disabled_employee()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if old.active and not new.active then
    update public.time_entries set ended_at=greatest(started_at,coalesce(last_seen_at,started_at)),
      correction_reason='Account deactivated by administrator'
    where user_id=new.id and ended_at is null;
  end if;
  return new;
end $$;
revoke all on function private.close_disabled_employee() from public, anon, authenticated;
drop trigger if exists close_disabled_employee on public.profiles;
create trigger close_disabled_employee after update of active on public.profiles
for each row execute function private.close_disabled_employee();
commit;

-- v1.3: replace code-based auto-onboarding with trusted Google onboarding.
-- Google Workspace onboarding. Existing profiles, administrator roles and
-- deactivated status are preserved; no new profile from email-only signup.
begin;
create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.email is null or lower(new.email) !~ '^[^@[:space:]]+@gatpsolutions[.]com$' then
    if tg_op = 'INSERT' or (tg_op = 'UPDATE' and new.email is distinct from old.email) then
      raise exception 'Use a GATP Solutions Google work account.';
    end if;
    return new;
  end if;
  -- app metadata is managed by Auth; never trust user-editable metadata for
  -- authorization. The Google provider and confirmed email are both required.
  if new.email_confirmed_at is not null and
     (new.raw_app_meta_data->>'provider' = 'google' or
      coalesce(new.raw_app_meta_data->'providers','[]'::jsonb) ? 'google') then
    insert into public.profiles (id,email,full_name,role)
    values (new.id,lower(new.email),
      coalesce(nullif(left(btrim(new.raw_user_meta_data->>'full_name'),120),''),split_part(lower(new.email),'@',1)),
      'member')
    on conflict (id) do update set email=excluded.email;
  end if;
  return new;
end $$;
revoke execute on function public.handle_new_user() from public,anon,authenticated;
drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
after insert or update of email_confirmed_at,email,raw_app_meta_data on auth.users
for each row execute function public.handle_new_user();
commit;

-- Google-only tracker access. Existing users, role assignments and history
-- are retained. The original Auth session method is checked, not a
-- user-editable claim or merely the existence of a linked Google account.
begin;
create or replace function private.is_google_session() returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce((auth.jwt()->'amr') @> '[{"method":"oauth"}]'::jsonb,false)
    and exists (
      select 1
      from auth.sessions s
      join auth.users u on u.id=s.user_id
      join auth.mfa_amr_claims a on a.session_id=s.id
      join auth.identities i on i.user_id=u.id and i.provider='google'
      where s.id=nullif(auth.jwt()->>'session_id','')::uuid
        and s.user_id=auth.uid()
        and s.oauth_client_id is null
        and (s.not_after is null or s.not_after>now())
        and a.authentication_method='oauth'
        and u.email_confirmed_at is not null
        and lower(u.email) ~ '^[^@[:space:]]+@gatpsolutions[.]com$'
        and lower(i.identity_data->>'email')=lower(u.email)
        and i.identity_data->>'email_verified'='true'
        and not exists (
          select 1 from auth.identities other
          where other.user_id=u.id and other.provider not in ('google','email')
        )
    );
$$;
revoke all on function private.is_google_session() from public,anon;
grant execute on function private.is_google_session() to authenticated;

create or replace function private.is_active() returns bool
language sql stable security definer set search_path = '' as $$
  select private.is_google_session() and exists(select 1 from public.profiles where id=auth.uid() and active);
$$;
create or replace function private.can_manage() returns bool
language sql stable security definer set search_path = '' as $$
  select private.is_google_session() and exists(select 1 from public.profiles where id=auth.uid() and active and role in ('admin','manager'));
$$;
create or replace function private.is_admin() returns bool
language sql stable security definer set search_path = '' as $$
  select private.is_google_session() and exists(select 1 from public.profiles where id=auth.uid() and active and role='admin');
$$;
-- Restrictive policies also protect self-profile access and future
-- permissive policies from bypassing the authentication requirement.
do $$
declare t text;
begin
  foreach t in array array['profiles','allowed_emails','settings','clients','tasks','time_entries','activity_slots','app_usage','screenshots','time_entry_audit'] loop
    execute format('drop policy if exists google_session_required on public.%I',t);
    execute format('create policy google_session_required on public.%I as restrictive for all to authenticated using ((select private.is_google_session())) with check ((select private.is_google_session()))',t);
  end loop;
end $$;
drop policy if exists google_session_required on storage.objects;
create policy google_session_required on storage.objects as restrictive for all to authenticated
using (bucket_id <> 'screenshots' or (select private.is_google_session()))
with check (bucket_id <> 'screenshots' or (select private.is_google_session()));
-- Existing retry predicates queried their own RLS-protected relation and
-- could recurse. Allow only retries for an already-recorded event belonging
-- to the current Google-authenticated employee and same time entry.
create or replace function private.has_own_screenshot(p_id uuid,p_entry uuid) returns boolean
language sql stable security definer set search_path='' as $$
  select private.is_active() and exists(select 1 from public.screenshots
  where id=p_id and time_entry_id=p_entry and user_id=auth.uid());
$$;
create or replace function private.has_own_app_event(p_id uuid,p_entry uuid) returns boolean
language sql stable security definer set search_path='' as $$
  select private.is_active() and exists(select 1 from public.app_usage
  where event_id=p_id and time_entry_id=p_entry and user_id=auth.uid());
$$;
revoke all on function private.has_own_screenshot(uuid,uuid), private.has_own_app_event(uuid,uuid) from public,anon;
grant execute on function private.has_own_screenshot(uuid,uuid), private.has_own_app_event(uuid,uuid) to authenticated;

drop policy if exists au_insert on public.app_usage;
create policy au_insert on public.app_usage for insert to authenticated with check
(user_id=auth.uid() and private.is_active() and exists
 (select 1 from public.time_entries e where e.id=time_entry_id and e.user_id=auth.uid()
 and (e.ended_at is null or private.has_own_app_event(app_usage.event_id,app_usage.time_entry_id))));
drop policy if exists ss_insert on public.screenshots;
create policy ss_insert on public.screenshots for insert to authenticated with check
(user_id=auth.uid() and private.is_active() and not deleted_by_user
 and storage_path is not null and split_part(storage_path,'/',1)=auth.uid()::text
 and exists(select 1 from public.time_entries e where e.id=time_entry_id and e.user_id=auth.uid()
 and (e.ended_at is null or private.has_own_screenshot(screenshots.id,screenshots.time_entry_id))));
commit;

-- Project-only tracking is the default; admins can restore the optional fields
-- independently. Preserve historic entries and the existing project/task tables.
begin;
alter table public.settings add column if not exists task_selection_enabled boolean not null default false;
alter table public.settings add column if not exists work_notes_enabled boolean not null default false;

create or replace function private.apply_tracking_fields() returns trigger
language plpgsql set search_path='' as $$
declare task_on boolean; notes_on boolean;
begin
  -- Admin manual corrections keep their separate audit reason.
  if new.source <> 'tracker' then return new; end if;
  select task_selection_enabled,work_notes_enabled into task_on,notes_on from public.settings where id=1;
  if not exists(select 1 from public.clients where id=new.client_id and active) then
    raise exception 'Choose an active project before starting your timer.';
  end if;
  if coalesce(task_on,false) then
    if not exists(select 1 from public.tasks where id=new.task_id and active
       and (client_id is null or client_id=new.client_id)) then
      raise exception 'Choose an active task for this project.';
    end if;
  else
    new.task_id=null;
  end if;
  if not coalesce(notes_on,false) then new.note=null; end if;
  return new;
end $$;
revoke execute on function private.apply_tracking_fields() from public,anon,authenticated;
drop trigger if exists apply_tracking_fields on public.time_entries;
create trigger apply_tracking_fields before insert on public.time_entries
for each row execute function private.apply_tracking_fields();
commit;

-- Idle review and inactive manual entries
begin;
-- Distinguish kept idle time from manual/active tracker time. Old data is untouched.
alter table public.settings alter column idle_minutes set default 10;
update public.settings set idle_minutes=10 where id=1;
alter table public.time_entries add column if not exists idle_parent_id uuid references public.time_entries(id) on delete set null;
alter table public.time_entries drop constraint if exists time_entries_source_check;
alter table public.time_entries add constraint time_entries_source_check check(source in ('tracker','manual','idle'));
create unique index if not exists time_entries_one_idle_per_parent on public.time_entries(idle_parent_id) where idle_parent_id is not null;

-- Employees may keep exactly one contiguous, closed idle interval from their
-- own completed tracker entry. No privilege to create manual admin time.
create or replace function private.validate_idle_entry()
returns trigger language plpgsql set search_path='' as $$
declare parent public.time_entries%rowtype;
begin
 if new.source <> 'idle' then
   if new.idle_parent_id is not null then raise exception 'Idle parent is only permitted for idle time.'; end if;
   return new;
 end if;
 if new.user_id is distinct from auth.uid() or not private.is_active() then
   raise exception 'You may only retain your own idle time.';
 end if;
 select * into parent from public.time_entries where id=new.idle_parent_id and user_id=new.user_id and source='tracker';
 if not found or parent.ended_at is null or new.started_at is distinct from parent.ended_at
    or new.ended_at is null or new.ended_at <= new.started_at
    or new.last_seen_at is distinct from new.ended_at or new.ended_at > now()+interval '5 minutes'
    or new.correction_reason is not null then
   raise exception 'Idle time must follow your completed tracker entry.';
 end if;
 if exists(select 1 from public.time_entries e where e.user_id=new.user_id and e.id<>new.id
   and e.started_at < new.ended_at and greatest(e.started_at,coalesce(e.ended_at,e.last_seen_at)) > new.started_at) then
   raise exception 'Idle time overlaps an existing entry.';
 end if;
 new.client_id=parent.client_id; new.task_id=parent.task_id; new.note=null;
 return new;
end $$;
revoke execute on function private.validate_idle_entry() from public,anon,authenticated;
drop trigger if exists validate_idle_entry on public.time_entries;
create trigger validate_idle_entry before insert on public.time_entries for each row execute function private.validate_idle_entry();

drop policy if exists te_insert on public.time_entries;
create policy te_insert on public.time_entries for insert to authenticated
with check (
 (private.is_admin() and source <> 'idle') or
 (user_id=auth.uid() and private.is_active() and correction_reason is null
   and ((source='tracker' and ended_at is null and idle_parent_id is null)
     or (source='idle' and ended_at is not null and idle_parent_id is not null)))
);
-- Inactive rows never gain synthetic activity; preserve the existing
-- security-invoker view columns and clipped tracker calculation.
create or replace view public.v_time_entries with (security_invoker = true) as
select e.id, e.user_id, p.full_name, p.email,
       e.client_id, c.name as client_name, e.task_id, t.name as task_name,
       e.started_at, e.ended_at,
       coalesce(e.ended_at,greatest(e.last_seen_at,e.started_at)) as effective_end,
       extract(epoch from coalesce(e.ended_at,greatest(e.last_seen_at,e.started_at))-e.started_at)::int as seconds,
       e.ended_at is null and e.last_seen_at>now()-interval '3 minutes' as is_running,
       e.note,e.source,
       case when e.source in ('manual','idle') then 0 else
       (select case when sum(x.tracked)>0 then round(100.0*sum(least(x.active,x.tracked))/sum(x.tracked))::int end
          from (select s.active_seconds as active,
            greatest(0,least(s.tracked_seconds,extract(epoch from
              least(coalesce(e.ended_at,greatest(e.last_seen_at,e.started_at)),s.slot_start+interval '10 minutes')
              -greatest(e.started_at,s.slot_start))::int)) as tracked
            from public.activity_slots s where s.time_entry_id=e.id) x)
       end as activity_pct
from public.time_entries e join public.profiles p on p.id=e.user_id
left join public.clients c on c.id=e.client_id left join public.tasks t on t.id=e.task_id;

-- Regardless of admin status, automatic measurement must not be attached to
-- an inactive interval. Existing rows are preserved for audit purposes.
create or replace function private.guard_inactive_measurement()
returns trigger language plpgsql set search_path='' as $$
begin
 if exists(select 1 from public.time_entries e where e.id=new.time_entry_id and e.source in ('idle','manual')) then
   raise exception 'Inactive time cannot contain recorded activity or screenshots.';
 end if;
 return new;
end $$;
revoke execute on function private.guard_inactive_measurement() from public,anon,authenticated;
do $$ declare t text; begin
 foreach t in array array['activity_slots','screenshots','app_usage'] loop
   execute format('drop trigger if exists guard_inactive_measurement on public.%I',t);
   execute format('create trigger guard_inactive_measurement before insert on public.%I for each row execute function private.guard_inactive_measurement()',t);
 end loop;
end $$;

commit;
