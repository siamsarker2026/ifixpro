-- Run once in the MAIN Supabase project using the SQL Editor.
-- Manual quantities are additional to scanned Glass records.
create table if not exists public.glass_manual_efficiency (
  technician_id uuid not null references public.technicians_vendors(id),
  work_date date not null,
  status text not null check (status in ('Open', 'Clay Done', 'Water Tape Remove Done')),
  quantity integer not null check (quantity >= 0),
  updated_at timestamptz not null default now(),
  updated_by uuid not null,
  primary key (technician_id, work_date, status)
);

alter table public.glass_manual_efficiency enable row level security;
revoke all on public.glass_manual_efficiency from anon, authenticated;
grant all on public.glass_manual_efficiency to service_role;
create index if not exists glass_manual_efficiency_work_date_idx
  on public.glass_manual_efficiency (work_date);
notify pgrst, 'reload schema';
