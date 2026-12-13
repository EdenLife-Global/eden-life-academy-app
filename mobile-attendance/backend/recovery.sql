-- Apply after schema.sql. Reclaim a profile with a one-time, high-entropy code.
begin;

alter table public.attendance_arrivals
  drop constraint attendance_arrivals_user_id_fkey,
  add constraint attendance_arrivals_user_id_fkey
    foreign key (user_id) references public.attendance_people(user_id)
    on update cascade on delete cascade;

create table public.attendance_recovery_codes (
  user_id uuid primary key references public.attendance_people(user_id)
    on update cascade on delete cascade,
  code_hash bytea unique not null
);

alter table public.attendance_recovery_codes enable row level security;
revoke all on public.attendance_recovery_codes from public, anon, authenticated;

create function public.issue_attendance_recovery_code()
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  member_id uuid := auth.uid();
  recovery_code uuid := gen_random_uuid();
begin
  if not coalesce((auth.jwt()->>'is_anonymous')::boolean, false)
     or not exists (select 1 from public.attendance_people where user_id = member_id) then
    raise exception 'An attendance profile is required.' using errcode = '42501';
  end if;
  insert into public.attendance_recovery_codes (user_id, code_hash)
  values (member_id, sha256(convert_to(recovery_code::text, 'UTF8')))
  on conflict (user_id) do update set code_hash = excluded.code_hash;
  return recovery_code;
end;
$$;

create function public.restore_attendance_profile(recovery_code uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  new_member_id uuid := auth.uid();
  old_member_id uuid;
begin
  if new_member_id is null
     or not coalesce((auth.jwt()->>'is_anonymous')::boolean, false) then
    raise exception 'A worker session is required.' using errcode = '42501';
  end if;
  if exists (select 1 from public.attendance_people where user_id = new_member_id) then
    raise exception 'This phone already has an attendance profile.' using errcode = '22023';
  end if;
  select user_id into old_member_id
  from public.attendance_recovery_codes
  where code_hash = sha256(convert_to(recovery_code::text, 'UTF8'))
  for update;
  if old_member_id is null then
    raise exception 'This recovery code is invalid or has already been used.' using errcode = '22023';
  end if;
  update public.attendance_people set user_id = new_member_id where user_id = old_member_id;
  delete from public.attendance_recovery_codes where user_id = new_member_id;
end;
$$;

revoke all on function public.issue_attendance_recovery_code() from public, anon, authenticated;
revoke all on function public.restore_attendance_profile(uuid) from public, anon, authenticated;
grant execute on function public.issue_attendance_recovery_code() to authenticated;
grant execute on function public.restore_attendance_profile(uuid) to authenticated;

commit;
