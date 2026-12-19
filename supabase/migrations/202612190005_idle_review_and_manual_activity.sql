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
