-- Apply to a dedicated Attendance Supabase project.
begin;

create table public.attendance_campuses (
  id text primary key,
  name text not null,
  latitude double precision not null check (latitude between -90 and 90),
  longitude double precision not null check (longitude between -180 and 180),
  radius_m integer not null check (radius_m between 50 and 500),
  enabled boolean not null default false
);

create table public.attendance_people (
  user_id uuid primary key references auth.users(id) on delete cascade default auth.uid(),
  first_name text not null check (length(btrim(first_name)) between 1 and 80),
  last_name text not null check (length(btrim(last_name)) between 1 and 80),
  position text not null check (position in ('Worker', 'Leader'))
);

create table public.attendance_admins (
  user_id uuid primary key references auth.users(id) on delete cascade
);

create table public.attendance_arrivals (
  user_id uuid not null references public.attendance_people(user_id) on delete cascade,
  campus_id text not null references public.attendance_campuses(id),
  arrived_at timestamptz not null,
  received_at timestamptz not null default now(),
  attendance_date date generated always as ((arrived_at at time zone 'Africa/Lagos')::date) stored,
  primary key (user_id, campus_id, attendance_date)
);

create index attendance_recent on public.attendance_arrivals (arrived_at desc);

alter table public.attendance_campuses enable row level security;
alter table public.attendance_people enable row level security;
alter table public.attendance_admins enable row level security;
alter table public.attendance_arrivals enable row level security;

revoke all on public.attendance_campuses, public.attendance_people,
  public.attendance_admins, public.attendance_arrivals from anon, authenticated;
grant select on public.attendance_campuses, public.attendance_people,
  public.attendance_admins, public.attendance_arrivals to authenticated;
grant insert (first_name, last_name, position) on public.attendance_people to authenticated;

create policy enabled_campuses on public.attendance_campuses for select to authenticated using (enabled);
create policy own_admin_grant on public.attendance_admins for select to authenticated
  using (user_id = (select auth.uid()));
create policy own_registration on public.attendance_people for insert to authenticated
  with check (user_id = (select auth.uid()) and coalesce((auth.jwt()->>'is_anonymous')::boolean, false));
create policy people_visibility on public.attendance_people for select to authenticated
  using (user_id = (select auth.uid()) or exists (select 1 from public.attendance_admins));
create policy arrivals_visibility on public.attendance_arrivals for select to authenticated
  using (user_id = (select auth.uid()) or exists (select 1 from public.attendance_admins));

create function public.record_attendance(campus text, detected_at timestamptz)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  member_id uuid := auth.uid();
begin
  if member_id is null or not exists (
    select 1 from public.attendance_people where user_id = member_id
  ) then
    raise exception 'Attendance registration required' using errcode = '42501';
  end if;
  if detected_at is null or detected_at > now() + interval '5 minutes'
     or detected_at < now() - interval '7 days' then
    raise exception 'Arrival timestamp outside sync window' using errcode = '22023';
  end if;
  if not exists (select 1 from public.attendance_campuses where id = campus and enabled) then
    raise exception 'Campus unavailable' using errcode = '22023';
  end if;
  insert into public.attendance_arrivals as arrivals (user_id, campus_id, arrived_at)
  values (member_id, campus, detected_at)
  on conflict (user_id, campus_id, attendance_date) do update
    set arrived_at = excluded.arrived_at
    where excluded.arrived_at < arrivals.arrived_at;
end;
$$;
revoke all on function public.record_attendance(text, timestamptz) from public, anon;
grant execute on function public.record_attendance(text, timestamptz) to authenticated;

commit;
