-- Run once in the MASTER Supabase project (device_master): SQL Editor -> Run.
-- Adds customer and invoice fields received from Dr.Fone.

alter table public.device_master
  add column if not exists customer_name text,
  add column if not exists invoice_no text,
  add column if not exists comments text;

notify pgrst, 'reload schema';
