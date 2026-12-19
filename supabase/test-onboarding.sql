-- Run against a test project or in a transaction. All test records roll back.
begin;
do $$
declare
  employee uuid := gen_random_uuid();
  other_employee uuid := gen_random_uuid();
  email_only uuid := gen_random_uuid();
  administrator uuid;
  entry uuid := gen_random_uuid();
  manual uuid := gen_random_uuid();
  running uuid := gen_random_uuid();
  shot uuid := gen_random_uuid();
  slot bigint;
  n int;
  denied boolean;
begin
  select id into administrator from public.profiles where role='admin' and active limit 1;
  if administrator is null then raise exception 'An existing verified admin is required for test.'; end if;
  insert into auth.users(id,email,raw_app_meta_data) values(employee,'test.'||employee||'@gatpsolutions.com','{"provider":"google","providers":["google"]}');
  if exists(select 1 from public.profiles where id=employee) then raise exception 'Unverified profile created'; end if;
  update auth.users set email_confirmed_at=now() where id=employee;
  if not exists(select 1 from public.profiles where id=employee and role='member' and active) then raise exception 'Verified member missing'; end if;
  denied:=false;
  begin insert into auth.users(id,email,email_confirmed_at) values(gen_random_uuid(),'test@example.invalid',now());
  exception when others then denied:=true; end;
  if not denied then raise exception 'External email accepted'; end if;
  insert into auth.users(id,email,email_confirmed_at,raw_app_meta_data) values(other_employee,'test.'||other_employee||'@gatpsolutions.com',now(),'{"provider":"google","providers":["google"]}');
  insert into auth.users(id,email,email_confirmed_at,raw_app_meta_data,raw_user_meta_data) values(email_only,'test.'||email_only||'@gatpsolutions.com',now(),'{"provider":"email"}','{"provider":"google","role":"admin"}');
  if exists(select 1 from public.profiles where id=email_only) then raise exception 'Non-Google metadata created profile';end if;
  update auth.users set raw_app_meta_data='{"provider":"email","providers":["email","google"]}' where id=email_only;
  if not exists(select 1 from public.profiles where id=email_only and role='member') then raise exception 'Google-linked account not provisioned as employee';end if;
  perform set_config('request.jwt.claim.sub',employee::text,true);
  execute 'set local role authenticated';
  if (select count(*) from public.profiles where id=other_employee) <> 0 then raise exception 'Cross-account profile visible'; end if;
  insert into public.time_entries(id,user_id,started_at,last_seen_at,source)
    values(entry,employee,now()-interval '2 hours',now()-interval '2 hours','tracker');
  insert into public.activity_slots(user_id,time_entry_id,slot_start,tracked_seconds,active_seconds)
    values(employee,entry,now()-interval '2 hours',60,30) returning id into slot;
  insert into public.screenshots(id,user_id,time_entry_id,taken_at,storage_path)
    values(shot,employee,entry,now()-interval '2 hours',employee||'/test/test.jpg');
  insert into public.app_usage(user_id,time_entry_id,slot_start,app_name,seconds)
    values(employee,entry,now()-interval '2 hours','test',30);
  update public.activity_slots set tracked_seconds=90,active_seconds=60 where id=slot;
  update public.time_entries set ended_at=now()-interval '1 hour',last_seen_at=now()-interval '1 hour' where id=entry;
  denied:=false;
  begin update public.time_entries set started_at=now()-interval '3 hours' where id=entry;
  exception when others then denied:=true;end;
  if not denied then raise exception 'Employee edited completed time';end if;
  denied:=false;
  begin update public.activity_slots set active_seconds=0 where id=slot;
  exception when others then denied:=true;end;
  if not denied then raise exception 'Employee edited completed activity';end if;
  update public.screenshots set storage_path=null where id=shot;
  get diagnostics n=row_count;
  if n<>0 then raise exception 'Employee removed screenshot';end if;
  denied:=false;
  begin insert into public.time_entries(user_id,started_at,ended_at,source)
    values(employee,now()-interval '1 hour',now(),'manual');
  exception when others then denied:=true;end;
  if not denied then raise exception 'Employee added manual time';end if;
  denied:=false;
  begin insert into public.app_usage(user_id,time_entry_id,slot_start,app_name,seconds)
    values(employee,entry,now(),'test',60);
  exception when others then denied:=true;end;
  if not denied then raise exception 'Employee added historical app usage';end if;
  insert into public.time_entries(id,user_id,started_at,last_seen_at,source)
    values(running,employee,now()-interval '15 minutes',now(),'tracker');
  execute 'reset role';
  perform set_config('request.jwt.claim.sub',administrator::text,true);
  execute 'set local role authenticated';
  update public.time_entries set started_at=now()-interval '2 hours 15 minutes',correction_reason='Test correction' where id=entry;
  if not exists(select 1 from public.time_entry_audit where entry_id=entry and action='correction' and reason='Test correction') then raise exception 'Correction audit missing';end if;
  insert into public.time_entries(id,user_id,started_at,ended_at,source,correction_reason)
    values(manual,employee,now()-interval '5 hours',now()-interval '4 hours','manual','Test manual');
  if not exists(select 1 from public.time_entry_audit where entry_id=manual and action='manual_add') then raise exception 'Manual audit missing';end if;
  update public.profiles set active=false where id=employee;
  if not exists(select 1 from public.time_entries where id=running and ended_at is not null) then raise exception 'Deactivated timer still open';end if;
  execute 'reset role';
  -- Reconfirmation cannot recreate or reactivate an existing profile.
  update auth.users set email_confirmed_at=now() where id=employee;
  if exists(select 1 from public.profiles where id=employee and active) then raise exception 'Disabled profile reactivated';end if;
  perform set_config('request.jwt.claim.sub',employee::text,true);
  execute 'set local role authenticated';
  if exists(select 1 from public.time_entries where user_id=employee) then raise exception 'Disabled employee can read time';end if;
  denied:=false;
  begin insert into public.time_entries(user_id,started_at,source)
    values(employee,now(),'tracker');
  exception when others then denied:=true;end;
  if not denied then raise exception 'Disabled employee can track';end if;
  execute 'reset role';
end $$;
rollback;
select 'PASS: verified Google company signup, employee isolation, immutable activity and screenshots, admin time corrections and audit, deactivation' as result;
