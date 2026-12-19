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
