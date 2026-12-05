-- Dr.Fone Pushes: counts done inside the database, so they are never cut off
-- by the 1,000-row read limit and the page loads fast.
-- Run once in the MASTER Supabase project: SQL Editor -> paste -> Run.
-- Safe to run again.

-- Fake/sample IMEI: fails the check digit or has a run of 8+ zeros
create or replace function public.drfone_is_test_imei(p_imei text)
returns boolean language plpgsql immutable as $$
declare s int := 0; d int;
begin
  if p_imei !~ '^\d{15}$' or p_imei ~ '0{8,}' then return true; end if;
  for i in 1..15 loop
    d := substr(p_imei, i, 1)::int;
    if i % 2 = 0 then d := d * 2; if d > 9 then d := d - 9; end if; end if;
    s := s + d;
  end loop;
  return s % 10 <> 0;
end $$;

-- Devices / test devices / calls / failed calls between two times
create or replace function public.drfone_push_summary(p_from timestamptz, p_to timestamptz)
returns json language sql stable as $$
  with l as (
    select status, dry_run, imeis from public.drfone_push_log
    where created_at >= p_from and created_at < p_to
  ), i as (
    select distinct unnest(imeis) as imei from l where status = 200 and not dry_run
  )
  select json_build_object(
    'calls',   (select count(*) from l),
    'failed',  (select count(*) from l where status >= 400),
    'devices', (select count(*) from i where not public.drfone_is_test_imei(imei)),
    'tests',   (select count(*) from i where public.drfone_is_test_imei(imei))
  )
$$;

-- Per station (tester name) for one period, real devices only
create or replace function public.drfone_push_stations(p_from timestamptz, p_to timestamptz)
returns table (name text, total bigint, added bigint, updated bigint, failed bigint, grades json)
language sql stable as $$
  with pushed as (
    select imei, min(created_at) as pushed_at
    from public.drfone_push_log, unnest(imeis) as imei
    where created_at >= p_from and created_at < p_to and status = 200 and not dry_run
    group by imei
  ), dev as (
    select coalesce(nullif(trim(d.tester_name), ''), '(no tester name)') as name,
           abs(extract(epoch from d.created_at - p.pushed_at)) < 120 as is_new,
           coalesce(trim(d.fail), '') <> '' as has_fail,
           d.grade
    from pushed p
    join public.device_master d on d.imei = p.imei
    where not public.drfone_is_test_imei(p.imei)
      and coalesce(d.serial, '') !~* '^ABCDEFGH'
  ), g as (
    select name, json_object_agg(grade, n order by grade) as grades
    from (select name, grade, count(*) n from dev where grade is not null and grade <> '' group by name, grade) x
    group by name
  )
  select dev.name, count(*), count(*) filter (where is_new), count(*) filter (where not is_new),
         count(*) filter (where has_fail), coalesce(max(g.grades::text)::json, '{}'::json)
  from dev left join g using (name)
  group by dev.name
  order by count(*) desc
$$;

-- Only the server (service role) calls these
revoke all on function public.drfone_push_summary(timestamptz, timestamptz) from public, anon, authenticated;
revoke all on function public.drfone_push_stations(timestamptz, timestamptz) from public, anon, authenticated;

notify pgrst, 'reload schema';
