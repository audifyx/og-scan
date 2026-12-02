-- Messages upgrade (2026-12-02): delete-for-everyone + pinned messages.
--
-- Delete-for-everyone is a HARD delete of the sender's own dm_messages
-- row. dm_message_reactions and dm_message_reads already cascade on
-- message delete. REPLICA IDENTITY FULL makes Realtime DELETE events
-- carry the deleted row identity so every client can remove it live.
--
-- Pins live in dm_pins. Group pins are admin-only; either participant
-- may pin in a 1:1. All cross-table checks go through SECURITY DEFINER
-- helpers (never policy subqueries against RLS-protected tables, which
-- caused the 2026-12-02 recursion outage).

alter table public.dm_messages replica identity full;

drop policy if exists dm_messages_participant_delete on public.dm_messages;
create policy dm_messages_sender_delete on public.dm_messages
  for delete to authenticated
  using (sender_id = auth.uid() and public.dm_is_participant(conversation_id, auth.uid()));

create or replace function public.dm_can_pin(conv_id uuid, uid uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.dm_is_participant(conv_id, uid)
    and (
      public.dm_is_admin(conv_id, uid)
      or exists (
        select 1 from public.dm_conversations c
        where c.id = conv_id and coalesce(c.is_group, false) = false
      )
    );
$$;

grant execute on function public.dm_can_pin(uuid, uuid) to authenticated;

create table if not exists public.dm_pins (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references public.dm_conversations(id) on delete cascade,
  message_id uuid not null references public.dm_messages(id) on delete cascade,
  pinned_by uuid not null,
  created_at timestamptz not null default now(),
  unique (conversation_id, message_id)
);

create index if not exists dm_pins_conversation_created_idx
  on public.dm_pins (conversation_id, created_at desc);
create index if not exists dm_pins_message_idx
  on public.dm_pins (message_id);

alter table public.dm_pins enable row level security;

drop policy if exists dm_pins_select on public.dm_pins;
create policy dm_pins_select on public.dm_pins
  for select to authenticated
  using (public.dm_is_participant(conversation_id, auth.uid()));

drop policy if exists dm_pins_insert on public.dm_pins;
create policy dm_pins_insert on public.dm_pins
  for insert to authenticated
  with check (pinned_by = auth.uid() and public.dm_can_pin(conversation_id, auth.uid()));

drop policy if exists dm_pins_delete on public.dm_pins;
create policy dm_pins_delete on public.dm_pins
  for delete to authenticated
  using (public.dm_can_pin(conversation_id, auth.uid()));

alter publication supabase_realtime add table public.dm_pins;
