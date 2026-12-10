-- Altered station portal: database, access rules and file storage.
-- Run this once in the Supabase SQL editor for the project.

-- ---------- tables ----------
create table if not exists public.stations (
  id uuid primary key references auth.users(id) on delete cascade,
  email text not null,
  call_letters text not null default '',
  market text not null default '',
  format text not null default '',
  contact_name text not null default '',
  auto_delivery boolean not null default true,
  delivery_email text,
  approved boolean not null default false,
  is_admin boolean not null default false,
  created_at timestamptz not null default now()
);

create table if not exists public.shows (
  number integer primary key,
  title text not null default '',
  air_date date,
  summary text not null default '',
  status text not null default 'draft' check (status in ('draft','published')),
  total_seconds numeric not null default 0,
  created_at timestamptz not null default now(),
  published_at timestamptz
);

create table if not exists public.breaks (
  show_number integer not null references public.shows(number) on delete cascade,
  n integer not null check (n between 1 and 8),
  title text not null default '',
  seconds numeric not null default 0,
  file_path text,
  primary key (show_number, n)
);

-- ---------- helpers ----------
create or replace function public.is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select is_admin from public.stations where id = auth.uid()), false)
$$;

create or replace function public.is_approved() returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select approved or is_admin from public.stations where id = auth.uid()), false)
$$;

-- A station row is created automatically when someone requests access.
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.stations (id, email, call_letters, market, format, contact_name, auto_delivery)
  values (
    new.id,
    new.email,
    coalesce(new.raw_user_meta_data->>'call_letters', ''),
    coalesce(new.raw_user_meta_data->>'market', ''),
    coalesce(new.raw_user_meta_data->>'format', ''),
    coalesce(new.raw_user_meta_data->>'contact_name', ''),
    coalesce((new.raw_user_meta_data->>'auto_delivery')::boolean, true)
  )
  on conflict (id) do nothing;
  return new;
end $$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

-- Stations can change their own delivery settings, but never approve themselves.
create or replace function public.protect_station_flags() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is not null and not public.is_admin() then
    new.approved := old.approved;
    new.is_admin := old.is_admin;
    new.email := old.email;
  end if;
  return new;
end $$;

drop trigger if exists protect_station_flags on public.stations;
create trigger protect_station_flags before update on public.stations
  for each row execute function public.protect_station_flags();

-- ---------- access rules ----------
alter table public.stations enable row level security;
alter table public.shows enable row level security;
alter table public.breaks enable row level security;

drop policy if exists stations_select on public.stations;
create policy stations_select on public.stations for select to authenticated
  using (id = auth.uid() or public.is_admin());

drop policy if exists stations_update on public.stations;
create policy stations_update on public.stations for update to authenticated
  using (id = auth.uid() or public.is_admin())
  with check (id = auth.uid() or public.is_admin());

drop policy if exists stations_delete on public.stations;
create policy stations_delete on public.stations for delete to authenticated
  using (public.is_admin());

drop policy if exists shows_select on public.shows;
create policy shows_select on public.shows for select to authenticated
  using (public.is_admin() or (status = 'published' and public.is_approved()));

drop policy if exists shows_write on public.shows;
create policy shows_write on public.shows for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

drop policy if exists breaks_select on public.breaks;
create policy breaks_select on public.breaks for select to authenticated
  using (
    public.is_admin()
    or (public.is_approved() and exists (
      select 1 from public.shows s where s.number = show_number and s.status = 'published'))
  );

drop policy if exists breaks_write on public.breaks;
create policy breaks_write on public.breaks for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

-- ---------- what the public website may see ----------
-- Title, summary, air date and break titles/lengths of the show that is
-- on the air now. No files, and nothing about shows loaded ahead.
create or replace function public.current_show() returns json
language sql stable security definer set search_path = public as $$
  select json_build_object(
    'number', s.number,
    'title', s.title,
    'summary', s.summary,
    'air_date', s.air_date,
    'breaks', coalesce((
      select json_agg(json_build_object('n', b.n, 'title', b.title, 'seconds', b.seconds) order by b.n)
      from public.breaks b where b.show_number = s.number), '[]'::json)
  )
  from public.shows s
  where s.status = 'published'
    and s.air_date <= (now() at time zone 'America/Chicago')::date
  order by s.air_date desc
  limit 1
$$;

revoke all on function public.current_show() from public;
grant execute on function public.current_show() to anon, authenticated;

-- ---------- file storage ----------
insert into storage.buckets (id, name, public)
values ('shows', 'shows', false)
on conflict (id) do nothing;

-- Files live at  <show number>_<air date>/ALT<show number>-<break>.mp3
drop policy if exists shows_files_read on storage.objects;
create policy shows_files_read on storage.objects for select to authenticated
  using (
    bucket_id = 'shows' and (
      public.is_admin()
      or (public.is_approved() and exists (
        select 1 from public.shows s
        where s.status = 'published'
          and s.number::text = split_part((storage.foldername(name))[1], '_', 1)))
    )
  );

drop policy if exists shows_files_insert on storage.objects;
create policy shows_files_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'shows' and public.is_admin());

drop policy if exists shows_files_update on storage.objects;
create policy shows_files_update on storage.objects for update to authenticated
  using (bucket_id = 'shows' and public.is_admin())
  with check (bucket_id = 'shows' and public.is_admin());

drop policy if exists shows_files_delete on storage.objects;
create policy shows_files_delete on storage.objects for delete to authenticated
  using (bucket_id = 'shows' and public.is_admin());

-- ---------- make yourself the admin ----------
-- After you have requested access on the site with your own email and
-- confirmed it, run this one line with that email filled in:
--
--   update public.stations set is_admin = true, approved = true where email = 'YOUR EMAIL HERE';
