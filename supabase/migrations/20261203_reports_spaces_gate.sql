-- 2026-12-03 FIX-B: moderation reports RLS + private Spaces gate.
--
-- Reports (audit Known Gap 5): the fnwr `reports` table exists
-- (id, user_id, data jsonb, created_at, updated_at) with RLS enabled
-- and ZERO policies — every authenticated insert from the app was
-- denied, so user reports silently degraded to device-only notes.
-- This adds insert-own + admin-select (mirroring support_reports).
-- No user SELECT: moderation reports are not readable by reporters.
-- The app inserts without RETURNING, so no SELECT qual is needed for
-- the insert path.
--
-- Private Spaces (audit Spaces [BUG][M]): spaces_public_read was
-- SELECT true, so is_private spaces were discoverable and joinable by
-- anyone despite the create-screen promise "Only people you invite by
-- DM can join". The new SELECT policy hides private spaces from
-- everyone except host / co-hosts / DM-invited users. Invites live in
-- space_invites.data ({space_id, to_user_id, from_user_id, role});
-- space_invited() is SECURITY DEFINER so the spaces policy never
-- depends on space_invites RLS (and space_invites policies never
-- reference spaces — no cycle).

-- ---------------------------------------------------------------------------
-- 1. reports: authenticated insert-own, admin-only select
-- ---------------------------------------------------------------------------
drop policy if exists reports_insert_own on public.reports;
create policy reports_insert_own on public.reports
  for insert to authenticated
  with check (auth.uid() = user_id);

drop policy if exists reports_admin_select on public.reports;
create policy reports_admin_select on public.reports
  for select to authenticated
  using ((auth.jwt() ->> 'email') = 'audifyx@gmail.com');

create index if not exists reports_created_idx
  on public.reports (created_at desc);

-- ---------------------------------------------------------------------------
-- 2. Private Spaces: invite-aware SELECT gate
-- ---------------------------------------------------------------------------
create or replace function public.space_invited(p_space_id uuid, p_user uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select p_user is not null and exists (
    select 1 from public.space_invites si
     where si.data ->> 'space_id' = p_space_id::text
       and si.data ->> 'to_user_id' = p_user::text
  );
$$;

grant execute on function public.space_invited(uuid, uuid) to anon, authenticated;

drop policy if exists spaces_public_read on public.spaces;
drop policy if exists spaces_read on public.spaces;
create policy spaces_read on public.spaces
  for select to anon, authenticated
  using (
    coalesce(is_private, false) = false
    or host_id = auth.uid()
    or user_id = auth.uid()
    or (auth.uid() is not null and auth.uid()::text = any (co_hosts))
    or public.space_invited(id, auth.uid())
  );

-- Invites themselves: only the inviter, the invitee, or the admin can
-- read them (was SELECT true — anyone could enumerate who was invited
-- where). The SECURITY DEFINER helper above bypasses this, so the
-- spaces gate is unaffected.
drop policy if exists space_invites_public_select on public.space_invites;
drop policy if exists space_invites_select_parties on public.space_invites;
create policy space_invites_select_parties on public.space_invites
  for select to authenticated
  using (
    auth.uid() = user_id
    or data ->> 'to_user_id' = auth.uid()::text
    or (auth.jwt() ->> 'email') = 'audifyx@gmail.com'
  );
