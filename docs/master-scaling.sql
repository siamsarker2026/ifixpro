-- Run once in the MASTER Supabase project (device_master): SQL Editor -> Run.
-- Safe to run again. Keeps Stock Master fast at 100,000+ devices.

-- 1) Colours per model for Parts Inventory, grouped in the database
--    (about a hundred rows back instead of every device).
create or replace function public.model_colours()
returns table (model text, color text, devices bigint)
language sql stable security definer set search_path = public as $$
  select trim(model), trim(color), count(*)
  from device_master
  where coalesce(trim(model), '') <> '' and coalesce(trim(color), '') <> ''
  group by trim(model), trim(color)
$$;
revoke all on function public.model_colours() from public, anon, authenticated;
grant execute on function public.model_colours() to service_role;

-- 2) Indexes, each added only if no index on that column exists yet
--    (inventory-scaling.sql may already have made some).
do $$
declare
  want text[][] := array[
    ['device_master', 'model'],
    ['device_master', 'color'],
    ['device_master', 'gb'],
    ['device_master', 'grade'],
    ['device_master', 'is_fail'],
    ['device_master', 'battery_pct'],
    ['device_master', 'updated_at'],
    ['device_master', 'tester_name']
  ];
  i int;
begin
  for i in 1 .. array_length(want, 1) loop
    if exists (select 1 from information_schema.columns
               where table_schema = 'public' and table_name = want[i][1] and column_name = want[i][2])
       and not exists (select 1 from pg_indexes
               where schemaname = 'public' and tablename = want[i][1]
                 and indexdef ~* ('\(' || want[i][2] || '[,)]'))
    then
      execute format('create index %I on public.%I (%I)',
                     want[i][1] || '_' || want[i][2] || '_idx', want[i][1], want[i][2]);
      raise notice 'created index on %.%', want[i][1], want[i][2];
    end if;
  end loop;
end $$;

-- IMEI must be unique (the Dr.Fone push relies on it); this only reports.
do $$
begin
  if not exists (select 1 from pg_indexes where schemaname = 'public' and tablename = 'device_master'
                 and indexdef ~* 'unique' and indexdef ~* '\(imei\)') then
    raise warning 'device_master.imei has no unique index - tell Claude before adding one';
  end if;
end $$;

analyze public.device_master;
notify pgrst, 'reload schema';
