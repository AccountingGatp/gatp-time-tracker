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
