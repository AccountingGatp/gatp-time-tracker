-- Run against a test project or in a transaction. All test records roll back.
begin;
do $$
declare
  employee uuid := gen_random_uuid();
  other_employee uuid := gen_random_uuid();
  email_only uuid := gen_random_uuid();
  administrator uuid;
  admin_session uuid;
  employee_session uuid := gen_random_uuid();
  password_session uuid := gen_random_uuid();
  otp_session uuid;
  tab text;
  project bigint;
  task bigint;
  tested_entry uuid := gen_random_uuid();
  task_entry uuid := gen_random_uuid();
  entry uuid := gen_random_uuid();
  manual uuid := gen_random_uuid();
  kept_idle uuid := gen_random_uuid();
  running uuid := gen_random_uuid();
  shot uuid := gen_random_uuid();
  slot bigint;
  n int;
  denied boolean;
begin
  select id into administrator from public.profiles where role='admin' and active limit 1;
  if administrator is null then raise exception 'An existing verified admin is required for test.'; end if;
  select s.id into admin_session from auth.sessions s join auth.mfa_amr_claims a on a.session_id=s.id
  where s.user_id=administrator and a.authentication_method='oauth' order by s.created_at desc limit 1;
  if admin_session is null then raise exception 'Administrator needs a real Google session first';end if;
  select s.id into otp_session from auth.sessions s join auth.mfa_amr_claims a on a.session_id=s.id
  where s.user_id=administrator and a.authentication_method='otp' order by s.created_at desc limit 1;
  -- Test settings changes and all inserted fixture rows in the rollback-only transaction.
  insert into public.clients(name) values('Regression-test '||gen_random_uuid()) returning id into project;
  insert into public.tasks(client_id,name) values(project,'Regression test task') returning id into task;
  update public.settings set task_selection_enabled=false,work_notes_enabled=false where id=1;
  insert into auth.sessions(id,user_id,created_at,updated_at) values(password_session,administrator,now(),now());
  insert into auth.mfa_amr_claims(id,session_id,created_at,updated_at,authentication_method)
    values(gen_random_uuid(),password_session,now(),now(),'password');
  perform set_config('request.jwt.claim.sub',administrator::text,true);
  perform set_config('request.jwt.claims',jsonb_build_object('sub',administrator,'session_id',password_session,'amr',jsonb_build_array(jsonb_build_object('method','password')))::text,true);
  execute 'set local role authenticated';
  if private.is_google_session() or private.is_admin() then raise exception 'Password session accepted';end if;
  foreach tab in array array['profiles','allowed_emails','settings','clients','tasks','time_entries','activity_slots','app_usage','screenshots','time_entry_audit','v_time_entries'] loop
    execute format('select count(*) from public.%I',tab) into n;
    if n<>0 then raise exception 'Password session can read %',tab;end if;
  end loop;
  select count(*) into n from storage.objects where bucket_id='screenshots';
  if n<>0 then raise exception 'Password session can read screenshot storage';end if;
  update public.profiles set role='member' where id=administrator;
  get diagnostics n=row_count;
  if n<>0 then raise exception 'Password session can modify admin profile';end if;
  execute 'reset role';
  if otp_session is not null then
    perform set_config('request.jwt.claims',jsonb_build_object('sub',administrator,'session_id',otp_session,'amr',jsonb_build_array(jsonb_build_object('method','otp')))::text,true);
    execute 'set local role authenticated';
    if private.is_google_session() or private.is_admin() or exists(select 1 from public.profiles) then raise exception 'OTP session accepted';end if;
    execute 'reset role';
  end if;
  -- Even a fictitious OAuth AMR cannot convert a password session.
  perform set_config('request.jwt.claims',jsonb_build_object('sub',administrator,'session_id',password_session,'amr',jsonb_build_array(jsonb_build_object('method','oauth')))::text,true);
  execute 'set local role authenticated';
  if private.is_google_session() then raise exception 'Non-OAuth server session accepted';end if;
  execute 'reset role';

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
  insert into auth.identities(provider_id,user_id,identity_data,provider,created_at,updated_at)
    values(employee::text,employee,jsonb_build_object('sub',employee,'email','test.'||employee||'@gatpsolutions.com','email_verified',true),'google',now(),now());
  insert into auth.sessions(id,user_id,created_at,updated_at) values(employee_session,employee,now(),now());
  insert into auth.mfa_amr_claims(id,session_id,created_at,updated_at,authentication_method)
    values(gen_random_uuid(),employee_session,now(),now(),'oauth');
  perform set_config('request.jwt.claim.sub',employee::text,true);
  perform set_config('request.jwt.claims',jsonb_build_object('sub',employee,'session_id',employee_session,'amr',jsonb_build_array(jsonb_build_object('method','oauth')))::text,true);
  execute 'set local role authenticated';
  if (select count(*) from public.profiles where id=other_employee) <> 0 then raise exception 'Cross-account profile visible'; end if;
  insert into public.time_entries(id,user_id,client_id,task_id,note,started_at,last_seen_at,source)
    values(entry,employee,project,task,'stale note',now()-interval '2 hours',now()-interval '2 hours','tracker');
  if not exists(select 1 from public.time_entries where id=entry and client_id=project and task_id is null and note is null) then
    raise exception 'Project-only mode retained disabled tracking fields';
  end if;
  denied:=false;
  begin insert into public.time_entries(user_id,started_at,source) values(employee,now(),'tracker');
  exception when others then denied:=true;end;
  if not denied then raise exception 'Tracker accepted a missing project';end if;

  insert into public.activity_slots(user_id,time_entry_id,slot_start,tracked_seconds,active_seconds)
    values(employee,entry,now()-interval '2 hours',60,30) returning id into slot;
  insert into public.screenshots(id,user_id,time_entry_id,taken_at,storage_path)
    values(shot,employee,entry,now()-interval '2 hours',employee||'/test/test.jpg');
  insert into public.app_usage(user_id,time_entry_id,slot_start,app_name,seconds)
    values(employee,entry,now()-interval '2 hours','test',30);
  update public.activity_slots set tracked_seconds=90,active_seconds=60 where id=slot;
  update public.time_entries set ended_at=now()-interval '1 hour',last_seen_at=now()-interval '1 hour' where id=entry;
  insert into public.time_entries(id,user_id,idle_parent_id,started_at,ended_at,last_seen_at,source)
    values(kept_idle,employee,entry,now()-interval '1 hour',now()-interval '40 minutes',now()-interval '40 minutes','idle');
  if not exists(select 1 from public.v_time_entries where id=kept_idle and activity_pct=0 and seconds=1200 and client_id=project) then
    raise exception 'Kept idle time should be 20 minutes with zero activity and original project';end if;
  denied:=false;
  begin insert into public.time_entries(user_id,idle_parent_id,started_at,ended_at,last_seen_at,source)
    values(employee,entry,now()-interval '1 hour',now()-interval '30 minutes',now()-interval '30 minutes','idle');
  exception when others then denied:=true;end;
  if not denied then raise exception 'Duplicate kept idle interval accepted';end if;
  denied:=false;
  begin insert into public.time_entries(user_id,idle_parent_id,started_at,ended_at,last_seen_at,source)
    values(other_employee,entry,now()-interval '1 hour',now()-interval '40 minutes',now()-interval '40 minutes','idle');
  exception when others then denied:=true;end;
  if not denied then raise exception 'Cross-account idle entry accepted';end if;
  denied:=false;
  begin insert into public.activity_slots(user_id,time_entry_id,slot_start,tracked_seconds,active_seconds)
    values(employee,kept_idle,now()-interval '1 hour',600,500);
  exception when others then denied:=true;end;
  if not denied then raise exception 'Inactive activity was fabricated';end if;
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
  insert into public.time_entries(id,user_id,client_id,started_at,last_seen_at,source)
    values(running,employee,project,now()-interval '15 minutes',now(),'tracker');
  execute 'reset role';
  perform set_config('request.jwt.claim.sub',administrator::text,true);
  perform set_config('request.jwt.claims',jsonb_build_object('sub',administrator,'session_id',admin_session,'amr',jsonb_build_array(jsonb_build_object('method','oauth')))::text,true);
  execute 'set local role authenticated';
  if not private.is_google_session() or not private.is_admin() then raise exception 'Real Google administrator session denied';end if;
  update public.time_entries set started_at=now()-interval '2 hours 15 minutes',correction_reason='Test correction' where id=entry;
  if not exists(select 1 from public.time_entry_audit where entry_id=entry and action='correction' and reason='Test correction') then raise exception 'Correction audit missing';end if;
  insert into public.time_entries(id,user_id,started_at,ended_at,source,correction_reason)
    values(manual,employee,now()-interval '5 hours',now()-interval '4 hours','manual','Test manual');
  if not exists(select 1 from public.v_time_entries where id=manual and activity_pct=0 and seconds=3600) then raise exception 'Manual time must be counted at zero percent'; end if;
  if not exists(select 1 from public.time_entry_audit where entry_id=manual and action='manual_add') then raise exception 'Manual audit missing';end if;
  update public.settings set task_selection_enabled=true,work_notes_enabled=true where id=1;
  execute 'reset role';
  perform set_config('request.jwt.claim.sub',employee::text,true);
  perform set_config('request.jwt.claims',jsonb_build_object('sub',employee,'session_id',employee_session,'amr',jsonb_build_array(jsonb_build_object('method','oauth')))::text,true);
  execute 'set local role authenticated';
  denied:=false;
  begin insert into public.time_entries(user_id,client_id,started_at,source) values(employee,project,now(),'tracker');
  exception when others then denied:=true;end;
  if not denied then raise exception 'Task-enabled mode accepted missing task';end if;
  insert into public.time_entries(id,user_id,client_id,task_id,note,started_at,source)
    values(task_entry,employee,project,task,'valid note',now(),'tracker');
  if not exists(select 1 from public.time_entries where id=task_entry and task_id=task and note='valid note') then raise exception 'Enabled task and note were lost';end if;
  update public.settings set task_selection_enabled=false where id=1;
  get diagnostics n=row_count;
  if n<>0 then raise exception 'Employee updated settings';end if;
  execute 'reset role';
  perform set_config('request.jwt.claim.sub',administrator::text,true);
  perform set_config('request.jwt.claims',jsonb_build_object('sub',administrator,'session_id',admin_session,'amr',jsonb_build_array(jsonb_build_object('method','oauth')))::text,true);
  execute 'set local role authenticated';
  update public.profiles set active=false where id=employee;
  if not exists(select 1 from public.time_entries where id=running and ended_at is not null) then raise exception 'Deactivated timer still open';end if;
  execute 'reset role';
  -- Reconfirmation cannot recreate or reactivate an existing profile.
  update auth.users set email_confirmed_at=now() where id=employee;
  if exists(select 1 from public.profiles where id=employee and active) then raise exception 'Disabled profile reactivated';end if;
  perform set_config('request.jwt.claim.sub',employee::text,true);
  perform set_config('request.jwt.claims',jsonb_build_object('sub',employee,'session_id',employee_session,'amr',jsonb_build_array(jsonb_build_object('method','oauth')))::text,true);
  execute 'set local role authenticated';
  if exists(select 1 from public.time_entries where user_id=employee) then raise exception 'Disabled employee can read time';end if;
  denied:=false;
  begin insert into public.time_entries(user_id,client_id,task_id,started_at,source)
    values(employee,project,task,now(),'tracker');
  exception when others then denied:=true;end;
  if not denied then raise exception 'Disabled employee can track';end if;
  execute 'reset role';
end $$;
rollback;
select 'PASS: idle retention, 0% manual and idle activity, project-only tracking, admin task/note settings, Google-only access (password and OTP denied), verified Google company signup, employee isolation, immutable activity and screenshots, admin time corrections and audit, deactivation' as result;
