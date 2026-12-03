-- 2026-12-03 FIX-B: community membership + community polls + community
-- post views/replies counters.
--
-- Context (audit Known Gaps 3 + 4): the fnwr `community_members` table
-- already exists (id, user_id, data, community_id, role, joined_at,
-- username, avatar_url) with cm_own_write + cm_public_read RLS, but it
-- has no (community_id, user_id) uniqueness, nothing maintains
-- communities.member_count, and the app never used it (joins were
-- AsyncStorage-only). community_posts has no poll column and no votes
-- table. This migration closes both, mirroring the social_poll_votes /
-- increment_post_views patterns from 20261202_social_media.sql.
--
-- RLS notes: community_is_creator() is SECURITY DEFINER and reads
-- `communities` only — communities policies never reference
-- community_members, so no policy cycle. cm_public_read (SELECT true)
-- already satisfies INSERT ... RETURNING for join inserts.

-- ---------------------------------------------------------------------------
-- 1. community_members: pair uniqueness + defaults
-- ---------------------------------------------------------------------------
-- Dedupe defensively before the unique index (keep the earliest row).
delete from public.community_members a
 using public.community_members b
 where a.community_id = b.community_id
   and a.user_id = b.user_id
   and a.ctid > b.ctid;

create unique index if not exists community_members_pair_uidx
  on public.community_members (community_id, user_id);

alter table public.community_members
  alter column role set default 'member',
  alter column joined_at set default now();

-- ---------------------------------------------------------------------------
-- 2. Creator moderation: the community creator can remove members and
--    promote/demote admins. Join/leave stays own-rows-only (cm_own_write).
-- ---------------------------------------------------------------------------
create or replace function public.community_is_creator(p_community_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.communities c
     where c.id = p_community_id
       and (c.created_by = auth.uid() or c.user_id = auth.uid())
  );
$$;

grant execute on function public.community_is_creator(uuid) to anon, authenticated;

drop policy if exists cm_creator_delete on public.community_members;
create policy cm_creator_delete on public.community_members
  for delete to authenticated
  using (public.community_is_creator(community_id) and user_id <> auth.uid());

drop policy if exists cm_creator_update on public.community_members;
create policy cm_creator_update on public.community_members
  for update to authenticated
  using (public.community_is_creator(community_id) and user_id <> auth.uid())
  with check (public.community_is_creator(community_id) and role in ('member', 'admin'));

-- ---------------------------------------------------------------------------
-- 3. member_count maintenance (real counts, never app-written guesses)
-- ---------------------------------------------------------------------------
create or replace function public.sync_community_member_count()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_community uuid := coalesce(new.community_id, old.community_id);
begin
  update public.communities
     set member_count = (select count(*) from public.community_members where community_id = v_community)
   where id = v_community;
  return coalesce(new, old);
end;
$$;

drop trigger if exists community_members_count_trg on public.community_members;
create trigger community_members_count_trg
  after insert or delete on public.community_members
  for each row execute function public.sync_community_member_count();

-- Creator membership row on community creation (role 'creator').
create or replace function public.community_creator_member()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_creator uuid := coalesce(new.created_by, new.user_id);
begin
  if v_creator is not null then
    insert into public.community_members (community_id, user_id, role, username)
    values (new.id, v_creator, 'creator', new.creator_name)
    on conflict (community_id, user_id) do nothing;
  end if;
  return new;
end;
$$;

drop trigger if exists communities_creator_member_trg on public.communities;
create trigger communities_creator_member_trg
  after insert on public.communities
  for each row execute function public.community_creator_member();

-- Backfill: creator rows for existing communities + honest counts.
insert into public.community_members (community_id, user_id, role, username)
select c.id, coalesce(c.created_by, c.user_id), 'creator', c.creator_name
  from public.communities c
 where coalesce(c.created_by, c.user_id) is not null
on conflict (community_id, user_id) do nothing;

update public.communities c
   set member_count = (select count(*) from public.community_members m where m.community_id = c.id);

-- ---------------------------------------------------------------------------
-- 4. Community polls: poll jsonb on community_posts + votes table
--    (mirror of social_messages.poll + social_poll_votes)
-- ---------------------------------------------------------------------------
alter table public.community_posts
  add column if not exists poll jsonb;

create table if not exists public.community_poll_votes (
  post_id uuid not null references public.community_posts(id) on delete cascade,
  user_id uuid not null,
  option_idx integer not null,
  created_at timestamptz not null default now(),
  primary key (post_id, user_id)
);

alter table public.community_poll_votes enable row level security;

drop policy if exists community_poll_votes_public_read on public.community_poll_votes;
create policy community_poll_votes_public_read on public.community_poll_votes
  for select to anon, authenticated
  using (true);

drop policy if exists community_poll_votes_own_insert on public.community_poll_votes;
create policy community_poll_votes_own_insert on public.community_poll_votes
  for insert to authenticated
  with check (user_id = auth.uid());

drop policy if exists community_poll_votes_own_update on public.community_poll_votes;
create policy community_poll_votes_own_update on public.community_poll_votes
  for update to authenticated
  using (user_id = auth.uid())
  with check (user_id = auth.uid());

drop policy if exists community_poll_votes_own_delete on public.community_poll_votes;
create policy community_poll_votes_own_delete on public.community_poll_votes
  for delete to authenticated
  using (user_id = auth.uid());

-- ---------------------------------------------------------------------------
-- 5. Honest view counts for community posts (mirror increment_post_views)
-- ---------------------------------------------------------------------------
create or replace function public.increment_community_post_views(p_post_id uuid)
returns integer
language sql
security definer
set search_path = public
as $$
  update public.community_posts
     set views_count = coalesce(views_count, 0) + 1
   where id = p_post_id
  returning views_count;
$$;

grant execute on function public.increment_community_post_views(uuid) to anon, authenticated;

-- ---------------------------------------------------------------------------
-- 6. replies_count maintenance: replies are community_posts rows with
--    thread_id = parent post id. The count is derived, never app-written.
-- ---------------------------------------------------------------------------
create or replace function public.sync_community_replies_count()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_parent uuid := coalesce(new.thread_id, old.thread_id);
begin
  if v_parent is not null then
    update public.community_posts
       set replies_count = (select count(*) from public.community_posts where thread_id = v_parent)
     where id = v_parent;
  end if;
  return coalesce(new, old);
end;
$$;

drop trigger if exists community_posts_replies_count_trg on public.community_posts;
create trigger community_posts_replies_count_trg
  after insert or delete on public.community_posts
  for each row execute function public.sync_community_replies_count();

-- Backfill replies_count from real thread rows (0 where none exist).
update public.community_posts p
   set replies_count = (select count(*) from public.community_posts r where r.thread_id = p.id)
 where p.thread_id is null;
