-- Box Builder: let every signed-in user see and work on all boxes.
-- Run once in the MAIN Supabase project: SQL Editor -> paste -> Run.
--
-- Why: the old policies only showed each user the boxes THEY created, so a
-- box made by one person was invisible to everyone else (0 open boxes), and
-- scanning a phone could not take it out of someone else's box.
-- Who can open Box Builder is still controlled by the app's module
-- permissions (box-builder), as for Faulty Pockets.

do $$
declare r record;
begin
  -- Remove the existing policies on these two tables, whatever they are named
  for r in select policyname, tablename from pg_policies
           where schemaname = 'public' and tablename in ('boxes', 'box_items') loop
    execute format('drop policy %I on public.%I', r.policyname, r.tablename);
  end loop;
end $$;

alter table public.boxes     enable row level security;
alter table public.box_items enable row level security;

create policy boxes_signed_in on public.boxes
  for all to authenticated using (true) with check (true);
create policy box_items_signed_in on public.box_items
  for all to authenticated using (true) with check (true);

notify pgrst, 'reload schema';
