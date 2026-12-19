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
