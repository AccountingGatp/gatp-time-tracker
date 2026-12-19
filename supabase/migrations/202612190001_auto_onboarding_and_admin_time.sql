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
