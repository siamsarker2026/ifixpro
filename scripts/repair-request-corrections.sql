-- Run once in the repair app's Supabase SQL editor. No tables are added.
-- Only the authenticated server endpoint may call this transaction.
-- Repair Request > Tech Transfer / Service Change: preview first, then save.
-- The selected date is inclusive in Dubai time; only the latest matching
-- record per IMEI is updated. Service changes must retain at least one service.
create or replace function public.correct_repair_requests(
  p_mode text, p_source uuid, p_destination uuid, p_start timestamptz,
  p_imeis text[], p_items jsonb, p_services uuid[]
) returns integer
language plpgsql
set search_path = public
as $$
declare
  snapshot jsonb;
  current_item public.repair_request_items%rowtype;
  after_item public.repair_request_items%rowtype;
  latest_id uuid;
  changed integer := 0;
begin
  set local lock_timeout = '5s';
  if p_mode is null or p_mode not in ('transfer', 'services')
    or coalesce(cardinality(p_imeis), 0) not between 1 and 500
    or jsonb_typeof(p_items) is distinct from 'array' then
    raise exception 'Invalid correction request.';
  end if;
  if jsonb_array_length(p_items) <> cardinality(p_imeis)
    or (select count(distinct x) from unnest(p_imeis) x) <> cardinality(p_imeis)
    or exists(select 1 from unnest(p_imeis) x where x is null or x !~ '^([0-9]{15}|[0-9]{1,6})$')
    or (select count(distinct x->>'imei') from jsonb_array_elements(p_items) x) <> cardinality(p_imeis) then
    raise exception 'Preview all IMEIs before saving.';
  end if;
  if p_mode = 'transfer' then
    if p_source is null or p_start is null then raise exception 'Choose date and current technician.'; end if;
    if p_destination is null or p_destination = p_source or not exists (
      select 1 from technicians_vendors where id = p_destination and is_active = true and type in ('repair', 'vendor')
    ) then raise exception 'Choose a different active destination technician.'; end if;
  elsif cardinality(p_imeis) <> 1 or coalesce(cardinality(p_services), 0) = 0
    or (select count(distinct x) from unnest(p_services) x) <> cardinality(p_services) then
    raise exception 'Choose at least one service for one IMEI.';
  end if;

  -- Keep the latest-record selection stable against normal scans and receives.
  lock table repair_request_items in share row exclusive mode;
  -- Lock in a consistent order; any conflict rolls back the whole correction.
  for snapshot in select value from jsonb_array_elements(p_items) order by value->>'id' loop
    select * into current_item from repair_request_items
      where id = (snapshot->>'id')::uuid for update;
    if not found then raise exception 'A previewed record was removed. Preview again.'; end if;
    if (p_mode = 'transfer' and (
      current_item.technician_id is distinct from p_source
      or current_item.created_at < p_start
    )) or not (current_item.imei = any(p_imeis))
      or current_item.imei is distinct from snapshot->>'imei'
      or current_item.current_status is distinct from snapshot->>'current_status'
      or current_item.created_at is distinct from (snapshot->>'created_at')::timestamptz
      or current_item.received_at is distinct from (snapshot->>'received_at')::timestamptz
      or to_jsonb(current_item.service_ids) is distinct from nullif(snapshot->'service_ids', 'null'::jsonb) then
      raise exception 'A previewed record changed. Preview again.';
    end if;
    select id into latest_id from repair_request_items
      where imei = current_item.imei
        and (p_mode = 'services' or (technician_id = p_source and created_at >= p_start))
      order by created_at desc, id desc limit 1;
    if latest_id <> current_item.id then raise exception 'A newer repair record exists. Preview again.'; end if;

    if p_mode = 'transfer' then
      update repair_request_items set technician_id = p_destination where id = current_item.id;
      update imei_assignments set technician_id = p_destination
        where repair_request_item_id = current_item.id and technician_id = p_source;
      update imei_lifecycle_events set technician_id = p_destination
        where repair_request_item_id = current_item.id and technician_id = p_source;
    else
      if exists (
        select 1 from unnest(p_services) requested
        where not exists (
          select 1 from services s where s.id = requested
            and (s.is_active = true or requested = any(coalesce(current_item.service_ids, '{}'::uuid[])))
        )
      ) then raise exception 'An added service is no longer active. Preview again.'; end if;
      update repair_request_items set service_ids = p_services where id = current_item.id;
    end if;
    select * into after_item from repair_request_items where id = current_item.id;
    if after_item.current_status is distinct from current_item.current_status
      or after_item.created_at is distinct from current_item.created_at
      or after_item.received_at is distinct from current_item.received_at
      or (to_jsonb(after_item) - 'technician_id' - 'service_ids' - 'updated_at')
        is distinct from (to_jsonb(current_item) - 'technician_id' - 'service_ids' - 'updated_at')
      or (p_mode = 'transfer' and (
        after_item.technician_id is distinct from p_destination
        or after_item.service_ids is distinct from current_item.service_ids
      ))
      or (p_mode = 'services' and (
        after_item.service_ids is distinct from p_services
        or after_item.technician_id is distinct from current_item.technician_id
      )) then
      raise exception 'Correction would change unrelated fields; all changes rolled back.';
    end if;
    changed := changed + 1;
  end loop;
  return changed;
end;
$$;
revoke all on function public.correct_repair_requests(text, uuid, uuid, timestamptz, text[], jsonb, uuid[]) from public, anon, authenticated;
grant execute on function public.correct_repair_requests(text, uuid, uuid, timestamptz, text[], jsonb, uuid[]) to service_role;
