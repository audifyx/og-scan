-- Fix: infinite recursion in DM RLS policies (user-reported 2026-12-02:
-- "infinite recursion detected in policy for relation dm_conversation_members").
--
-- Root cause: dm_members_select/delete/update/insert policies contain
-- EXISTS subqueries against dm_conversation_members itself, and
-- dm_conv_participant + dm_messages/reads/reactions policies chain into
-- it, so any authenticated inbox load recursed (42P17).
--
-- Fix: SECURITY DEFINER helper functions (owned by postgres, bypass RLS)
-- perform the membership/participant lookups, and every DM policy calls
-- the helpers instead of subquerying RLS-protected tables. Semantics are
-- unchanged: participants (user_a/user_b/legacy user_id) + group members,
-- admins manage members, creators can seed membership.

create or replace function public.dm_is_member(conv_id uuid, uid uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.dm_conversation_members m
    where m.conversation_id = conv_id and m.user_id = uid
  );
$$;

create or replace function public.dm_is_admin(conv_id uuid, uid uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.dm_conversation_members m
    where m.conversation_id = conv_id and m.user_id = uid and m.role = 'admin'
  );
$$;

create or replace function public.dm_is_creator(conv_id uuid, uid uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.dm_conversations c
    where c.id = conv_id and c.created_by = uid
  );
$$;

create or replace function public.dm_is_participant(conv_id uuid, uid uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.dm_conversations c
    where c.id = conv_id
      and (c.user_a = uid or c.user_b = uid or c.user_id = uid)
  ) or public.dm_is_member(conv_id, uid);
$$;

create or replace function public.dm_can_access_message(msg_id uuid, uid uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.dm_messages m
    where m.id = msg_id and public.dm_is_participant(m.conversation_id, uid)
  );
$$;

grant execute on function public.dm_is_member(uuid, uuid) to authenticated;
grant execute on function public.dm_is_admin(uuid, uuid) to authenticated;
grant execute on function public.dm_is_creator(uuid, uuid) to authenticated;
grant execute on function public.dm_is_participant(uuid, uuid) to authenticated;
grant execute on function public.dm_can_access_message(uuid, uuid) to authenticated;

-- dm_conversation_members -------------------------------------------------
drop policy if exists dm_members_select on public.dm_conversation_members;
create policy dm_members_select on public.dm_conversation_members
  for select to authenticated
  using (public.dm_is_member(conversation_id, auth.uid()) or public.dm_is_creator(conversation_id, auth.uid()));

drop policy if exists dm_members_insert on public.dm_conversation_members;
create policy dm_members_insert on public.dm_conversation_members
  for insert to authenticated
  with check (public.dm_is_creator(conversation_id, auth.uid()) or public.dm_is_admin(conversation_id, auth.uid()));

drop policy if exists dm_members_update on public.dm_conversation_members;
create policy dm_members_update on public.dm_conversation_members
  for update to authenticated
  using (public.dm_is_admin(conversation_id, auth.uid()))
  with check (public.dm_is_admin(conversation_id, auth.uid()));

drop policy if exists dm_members_delete on public.dm_conversation_members;
create policy dm_members_delete on public.dm_conversation_members
  for delete to authenticated
  using (user_id = auth.uid() or public.dm_is_admin(conversation_id, auth.uid()));

-- dm_conversations ---------------------------------------------------------
-- with_check keeps direct new-row column comparisons so INSERT of a fresh
-- conversation (row not yet visible to the helper) still authorizes.
drop policy if exists dm_conv_participant on public.dm_conversations;
create policy dm_conv_participant on public.dm_conversations
  for all to authenticated
  using (public.dm_is_participant(id, auth.uid()))
  with check (
    auth.uid() = user_a or auth.uid() = user_b or auth.uid() = user_id
    or public.dm_is_member(id, auth.uid())
  );

-- dm_messages --------------------------------------------------------------
drop policy if exists dm_messages_participant_select on public.dm_messages;
create policy dm_messages_participant_select on public.dm_messages
  for select to authenticated
  using (public.dm_is_participant(conversation_id, auth.uid()));

drop policy if exists dm_messages_participant_insert on public.dm_messages;
create policy dm_messages_participant_insert on public.dm_messages
  for insert to authenticated
  with check (sender_id = auth.uid() and public.dm_is_participant(conversation_id, auth.uid()));

drop policy if exists dm_messages_participant_update on public.dm_messages;
create policy dm_messages_participant_update on public.dm_messages
  for update to authenticated
  using (public.dm_is_participant(conversation_id, auth.uid()))
  with check (public.dm_is_participant(conversation_id, auth.uid()));

drop policy if exists dm_messages_participant_delete on public.dm_messages;
create policy dm_messages_participant_delete on public.dm_messages
  for delete to authenticated
  using (public.dm_is_participant(conversation_id, auth.uid()));

-- dm_message_reads ---------------------------------------------------------
drop policy if exists dm_reads_select on public.dm_message_reads;
create policy dm_reads_select on public.dm_message_reads
  for select to authenticated
  using (public.dm_can_access_message(message_id, auth.uid()));

drop policy if exists dm_reads_insert on public.dm_message_reads;
create policy dm_reads_insert on public.dm_message_reads
  for insert to authenticated
  with check (user_id = auth.uid() and public.dm_can_access_message(message_id, auth.uid()));

-- dm_message_reactions -----------------------------------------------------
drop policy if exists dm_reactions_select on public.dm_message_reactions;
create policy dm_reactions_select on public.dm_message_reactions
  for select to authenticated
  using (public.dm_can_access_message(message_id, auth.uid()));

drop policy if exists dm_reactions_insert on public.dm_message_reactions;
create policy dm_reactions_insert on public.dm_message_reactions
  for insert to authenticated
  with check (user_id = auth.uid() and public.dm_can_access_message(message_id, auth.uid()));

-- dm_reactions_delete (user_id = auth.uid()) is not recursive; unchanged.
