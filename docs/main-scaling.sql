-- Run once in the MAIN Supabase project: SQL Editor -> Run. Safe to run again.
-- Adds indexes for the lookups that grow with data (IMEI searches in Trace
-- History, daily/monthly reports). Each is added only if that column has no
-- index yet, so nothing is duplicated.

do $$
declare
  want text[][] := array[
    ['repair_request_items', 'imei'],
    ['repair_request_items', 'received_at'],
    ['repair_request_items', 'request_id'],
    ['repair_request_items', 'technician_id'],
    ['damage_records', 'imei'],
    ['damage_records', 'damage_date'],
    ['box_items', 'imei'],
    ['box_items', 'box_id'],
    ['repair_history_events', 'imei'],
    ['imei_assignments', 'imei'],
    ['imei_lifecycle_events', 'imei'],
    ['parts_movements', 'type_id'],
    ['parts_movements', 'created_at'],
    ['daily_efficiency', 'work_date'],
    ['daily_technician_stock', 'stock_date']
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
