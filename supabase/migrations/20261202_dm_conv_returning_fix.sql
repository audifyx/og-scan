-- Follow-up to 20261202_dm_rls_recursion_fix.sql.
--
-- INSERT ... RETURNING on dm_conversations failed with 42501
-- ("new row violates row-level security policy"): the SELECT qual
-- dm_is_participant(id, ...) looks the row up by subquery, but the
-- statement snapshot does not yet contain the just-inserted row, so
-- the returned row failed the SELECT policy. PostgREST inserts use
-- RETURNING, so creating any conversation broke.
--
-- Fix: the qual also accepts the direct participant columns of the
-- row itself (equivalent for existing rows, and visible to RETURNING).
drop policy if exists dm_conv_participant on public.dm_conversations;
create policy dm_conv_participant on public.dm_conversations
  for all to authenticated
  using (
    auth.uid() = user_a or auth.uid() = user_b or auth.uid() = user_id
    or public.dm_is_member(id, auth.uid())
  )
  with check (
    auth.uid() = user_a or auth.uid() = user_b or auth.uid() = user_id
    or public.dm_is_member(id, auth.uid())
  );
