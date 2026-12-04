-- Faulty Pockets (Box Builder): run once in the MAIN Supabase project.
-- SQL Editor -> paste -> Run. Safe to run again.
--
-- A pocket is a bag/tray for faulty phones (e.g. "LCD broken"). It gets a
-- barcode label (FP-00001). Scan the label, then scan IMEIs into it.
-- An IMEI is in at most one pocket: scanning it into another pocket moves it.

create sequence if not exists public.faulty_pocket_seq;

create table if not exists public.faulty_pockets (
  id         uuid primary key default gen_random_uuid(),
  code       text not null unique
             default ('FP-' || lpad(nextval('public.faulty_pocket_seq')::text, 5, '0')),
  name       text not null check (length(trim(name)) > 0),
  note       text,
  status     text not null default 'Open' check (status in ('Open', 'Closed')),
  created_by uuid default auth.uid(),
  created_at timestamptz not null default now(),
  closed_at  timestamptz
);

create table if not exists public.faulty_pocket_items (
  id         uuid primary key default gen_random_uuid(),
  pocket_id  uuid not null references public.faulty_pockets(id) on delete cascade,
  imei       text not null unique,
  model      text,
  color      text,
  gb         text,
  in_master  boolean not null default true, -- false = IMEI not found in Stock Master
  added_by   uuid default auth.uid(),
  added_at   timestamptz not null default now()
);
create index if not exists faulty_pocket_items_pocket_idx on public.faulty_pocket_items (pocket_id);

-- History of every scan in / move / removal, for tracing a phone later
create table if not exists public.faulty_pocket_events (
  id          bigint generated always as identity primary key,
  imei        text not null,
  action      text not null check (action in ('added', 'moved', 'removed')),
  pocket_id   uuid references public.faulty_pockets(id) on delete set null,
  from_pocket uuid references public.faulty_pockets(id) on delete set null,
  done_by     uuid default auth.uid(),
  done_at     timestamptz not null default now()
);
create index if not exists faulty_pocket_events_imei_idx on public.faulty_pocket_events (imei);

-- Signed-in users can use pockets (the page itself is limited to roles
-- with the Box Builder module).
alter table public.faulty_pockets      enable row level security;
alter table public.faulty_pocket_items enable row level security;
alter table public.faulty_pocket_events enable row level security;

drop policy if exists fp_all on public.faulty_pockets;
create policy fp_all on public.faulty_pockets for all to authenticated using (true) with check (true);
drop policy if exists fpi_all on public.faulty_pocket_items;
create policy fpi_all on public.faulty_pocket_items for all to authenticated using (true) with check (true);
drop policy if exists fpe_read on public.faulty_pocket_events;
create policy fpe_read on public.faulty_pocket_events for select to authenticated using (true);
drop policy if exists fpe_insert on public.faulty_pocket_events;
create policy fpe_insert on public.faulty_pocket_events for insert to authenticated with check (true);

grant usage on sequence public.faulty_pocket_seq to authenticated;

notify pgrst, 'reload schema';
