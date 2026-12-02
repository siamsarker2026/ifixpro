-- Parts Inventory: colours for Charging Port, Back Glass, Housing (and any
-- part you tick "Has colours" on).
-- Run once in the MAIN Supabase project: SQL Editor -> paste -> Run.
-- Safe to run again.
--
-- How it works
--   parts_stock.qty stays the TOTAL for model x part, exactly as today, and the
--   existing functions (parts_apply_movement, parts_create_return, ...) are not
--   changed. parts_stock_colour holds the split by colour. Whatever part of the
--   total has no colour yet shows as "No colour" (total minus all colours), so
--   existing stock needs no migration: give it colours with "Assign colour".

-- 1) Which parts come in colours
alter table public.parts_types add column if not exists has_colours boolean not null default false;

update public.parts_types set has_colours = true
where is_active and name ilike '%charging port%';

insert into public.parts_types (name, category, sort_order, has_colours)
select v.name, 'Housing & Glass', (select coalesce(max(sort_order), 0) from public.parts_types) + v.ord, true
from (values ('Back Glass', 1), ('Housing', 2)) as v(name, ord)
where not exists (select 1 from public.parts_types t where lower(t.name) = lower(v.name));

update public.parts_types set has_colours = true
where lower(name) in ('back glass', 'housing');

-- 2) Colour on movements and returns (null = no colour)
alter table public.parts_movements add column if not exists colour text;
alter table public.parts_returns  add column if not exists colour text;

-- 3) Stock per colour
create table if not exists public.parts_stock_colour (
  model_id   uuid not null references public.parts_models(id),
  type_id    uuid not null references public.parts_types(id),
  colour     text not null check (length(trim(colour)) > 0),
  qty        integer not null default 0 check (qty >= 0),
  min_qty    integer not null default 0 check (min_qty >= 0),
  updated_at timestamptz not null default now(),
  primary key (model_id, type_id, colour)
);

alter table public.parts_stock_colour enable row level security;
drop policy if exists parts_stock_colour_read on public.parts_stock_colour;
create policy parts_stock_colour_read on public.parts_stock_colour
  for select to authenticated using (true);
-- No insert/update/delete policies: changes go only through the functions below.

-- Helpers ----------------------------------------------------------------

-- Lock the colour row (creating it at 0 if new) and return its qty.
create or replace function public._parts_colour_lock(p_model uuid, p_type uuid, p_colour text)
returns integer language plpgsql security definer set search_path = public as $$
declare v int;
begin
  insert into parts_stock_colour (model_id, type_id, colour) values (p_model, p_type, p_colour)
  on conflict do nothing;
  select qty into v from parts_stock_colour
  where model_id = p_model and type_id = p_type and colour = p_colour for update;
  return v;
end $$;

-- Stock with no colour = total minus all colours. Locks the total row.
create or replace function public._parts_uncoloured(p_model uuid, p_type uuid)
returns integer language plpgsql security definer set search_path = public as $$
declare v_total int; v_col int;
begin
  select coalesce(qty, 0) into v_total from parts_stock
  where model_id = p_model and type_id = p_type for update;
  select coalesce(sum(qty), 0) into v_col from parts_stock_colour
  where model_id = p_model and type_id = p_type;
  return coalesce(v_total, 0) - v_col;
end $$;

-- Tag the movement just written in this transaction with its colour.
create or replace function public._parts_tag_last_movement(p_model uuid, p_type uuid, p_colour text)
returns void language sql security definer set search_path = public as $$
  update parts_movements set colour = p_colour
  where id = (
    select id from parts_movements
    where model_id = p_model and type_id = p_type and colour is null
      and created_at >= now() - interval '5 seconds'
    order by created_at desc limit 1
  );
$$;

-- Public functions --------------------------------------------------------

-- Any stock change for a colour part. p_colour null = the "No colour" stock.
-- Same arguments as parts_apply_movement plus p_colour; returns the new total.
create or replace function public.parts_colour_movement(
  p_model uuid, p_type uuid, p_colour text, p_movement text, p_delta integer,
  p_unit_cost numeric default null, p_supplier uuid default null,
  p_reference text default null, p_note text default null, p_date date default null
) returns integer language plpgsql security definer set search_path = public as $$
declare v_colour text := nullif(trim(coalesce(p_colour, '')), ''); v_have int; v_total int;
begin
  if auth.uid() is null then raise exception 'Not signed in'; end if;
  perform _parts_uncoloured(p_model, p_type); -- locks the total row first

  if v_colour is not null then
    v_have := _parts_colour_lock(p_model, p_type, v_colour);
    if v_have + p_delta < 0 then
      raise exception 'Not enough % stock: only % in stock', v_colour, v_have;
    end if;
  else
    v_have := _parts_uncoloured(p_model, p_type);
    if v_have + p_delta < 0 then
      raise exception 'Not enough stock with no colour: only %', v_have;
    end if;
  end if;

  v_total := parts_apply_movement(
    p_model => p_model, p_type => p_type, p_movement => p_movement, p_delta => p_delta,
    p_unit_cost => p_unit_cost, p_supplier => p_supplier, p_reference => p_reference,
    p_note => p_note, p_date => p_date);

  if v_colour is not null then
    update parts_stock_colour set qty = qty + p_delta, updated_at = now()
    where model_id = p_model and type_id = p_type and colour = v_colour;
    perform _parts_tag_last_movement(p_model, p_type, v_colour);
  end if;
  return v_total;
end $$;

-- Move pieces between colours without changing the total, e.g. give existing
-- "No colour" stock its colour. p_from / p_to null = "No colour".
create or replace function public.parts_colour_assign(
  p_model uuid, p_type uuid, p_from text, p_to text, p_qty integer
) returns void language plpgsql security definer set search_path = public as $$
declare v_from text := nullif(trim(coalesce(p_from, '')), '');
        v_to   text := nullif(trim(coalesce(p_to, '')), '');
        v_have int;
begin
  if auth.uid() is null then raise exception 'Not signed in'; end if;
  if p_qty is null or p_qty <= 0 then raise exception 'Enter a quantity of 1 or more'; end if;
  if v_from is not distinct from v_to then raise exception 'Choose two different colours'; end if;
  perform _parts_uncoloured(p_model, p_type);

  if v_from is null then v_have := _parts_uncoloured(p_model, p_type);
  else v_have := _parts_colour_lock(p_model, p_type, v_from); end if;
  if v_have < p_qty then
    raise exception 'Only % in %', v_have, coalesce(v_from, 'No colour');
  end if;

  if v_from is not null then
    update parts_stock_colour set qty = qty - p_qty, updated_at = now()
    where model_id = p_model and type_id = p_type and colour = v_from;
  end if;
  if v_to is not null then
    perform _parts_colour_lock(p_model, p_type, v_to);
    update parts_stock_colour set qty = qty + p_qty, updated_at = now()
    where model_id = p_model and type_id = p_type and colour = v_to;
  end if;
end $$;

create or replace function public.parts_colour_set_min(
  p_model uuid, p_type uuid, p_colour text, p_min integer
) returns void language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'Not signed in'; end if;
  if p_min is null or p_min < 0 then raise exception 'Enter a minimum of 0 or more'; end if;
  perform _parts_colour_lock(p_model, p_type, trim(p_colour));
  update parts_stock_colour set min_qty = p_min, updated_at = now()
  where model_id = p_model and type_id = p_type and colour = trim(p_colour);
end $$;

-- Return to supplier for a colour (null = No colour).
create or replace function public.parts_colour_create_return(
  p_model uuid, p_type uuid, p_colour text, p_qty integer, p_supplier uuid, p_reason text
) returns void language plpgsql security definer set search_path = public as $$
declare v_colour text := nullif(trim(coalesce(p_colour, '')), ''); v_have int; v_id uuid;
begin
  if auth.uid() is null then raise exception 'Not signed in'; end if;
  perform _parts_uncoloured(p_model, p_type);
  if v_colour is not null then
    v_have := _parts_colour_lock(p_model, p_type, v_colour);
  else
    v_have := _parts_uncoloured(p_model, p_type);
  end if;
  if v_have < p_qty then
    raise exception 'Not enough % stock: only %', coalesce(v_colour, 'no-colour'), v_have;
  end if;

  perform parts_create_return(p_model => p_model, p_type => p_type, p_qty => p_qty, p_supplier => p_supplier, p_reason => p_reason);

  if v_colour is not null then
    update parts_stock_colour set qty = qty - p_qty, updated_at = now()
    where model_id = p_model and type_id = p_type and colour = v_colour;
    perform _parts_tag_last_movement(p_model, p_type, v_colour);
    select id into v_id from parts_returns
    where model_id = p_model and type_id = p_type and colour is null
    order by created_at desc limit 1;
    update parts_returns set colour = v_colour where id = v_id;
  end if;
end $$;

-- Close a return; Replaced / Cancelled put the pieces back into its colour.
create or replace function public.parts_colour_resolve_return(
  p_return uuid, p_status text, p_note text default null
) returns void language plpgsql security definer set search_path = public as $$
declare r parts_returns%rowtype; v_before int; v_after int;
begin
  if auth.uid() is null then raise exception 'Not signed in'; end if;
  select * into r from parts_returns where id = p_return for update;
  if not found then raise exception 'Return not found'; end if;
  if r.colour is null then
    perform parts_resolve_return(p_return => p_return, p_status => p_status, p_note => p_note);
    return;
  end if;

  perform _parts_uncoloured(r.model_id, r.type_id);
  select coalesce(qty, 0) into v_before from parts_stock where model_id = r.model_id and type_id = r.type_id;
  perform parts_resolve_return(p_return => p_return, p_status => p_status, p_note => p_note);
  select coalesce(qty, 0) into v_after from parts_stock where model_id = r.model_id and type_id = r.type_id;

  -- Whatever the total went up by goes back to the return's colour
  if v_after > v_before then
    perform _parts_colour_lock(r.model_id, r.type_id, r.colour);
    update parts_stock_colour set qty = qty + (v_after - v_before), updated_at = now()
    where model_id = r.model_id and type_id = r.type_id and colour = r.colour;
    perform _parts_tag_last_movement(r.model_id, r.type_id, r.colour);
  end if;
end $$;

revoke all on function public._parts_colour_lock(uuid, uuid, text) from public, anon, authenticated;
revoke all on function public._parts_uncoloured(uuid, uuid) from public, anon, authenticated;
revoke all on function public._parts_tag_last_movement(uuid, uuid, text) from public, anon, authenticated;
revoke all on function public.parts_colour_movement(uuid, uuid, text, text, integer, numeric, uuid, text, text, date) from public, anon;
revoke all on function public.parts_colour_assign(uuid, uuid, text, text, integer) from public, anon;
revoke all on function public.parts_colour_set_min(uuid, uuid, text, integer) from public, anon;
revoke all on function public.parts_colour_create_return(uuid, uuid, text, integer, uuid, text) from public, anon;
revoke all on function public.parts_colour_resolve_return(uuid, text, text) from public, anon;
grant execute on function public.parts_colour_movement(uuid, uuid, text, text, integer, numeric, uuid, text, text, date) to authenticated;
grant execute on function public.parts_colour_assign(uuid, uuid, text, text, integer) to authenticated;
grant execute on function public.parts_colour_set_min(uuid, uuid, text, integer) to authenticated;
grant execute on function public.parts_colour_create_return(uuid, uuid, text, integer, uuid, text) to authenticated;
grant execute on function public.parts_colour_resolve_return(uuid, text, text) to authenticated;

notify pgrst, 'reload schema';
