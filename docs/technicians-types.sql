-- Run once in the MAIN Supabase project.
-- Replaces the technicians_vendors type constraint with: repair, glass, vendor.
-- Existing internal technicians are migrated to repair.

alter table public.technicians_vendors
  drop constraint if exists technicians_vendors_type_check;

update public.technicians_vendors
set type = 'repair'
where type = 'internal';

alter table public.technicians_vendors
  add constraint technicians_vendors_type_check
  check (type in ('repair', 'glass', 'vendor'));
