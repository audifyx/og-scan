-- OrbitX Social redesign (2026-12-02): media posts, polls, views, upload security.
--
-- 1. social_messages gains media + token + poll + views columns so the
--    mobile Social feed can carry image/video posts, CA token embeds and
--    polls as first-class rows (previously text-only).
-- 2. social_poll_votes: one vote per user per poll post, own-row writes.
-- 3. Guard trigger on social_messages UPDATE: the broad
--    social_msg_like_update policy (qual true) lets any signed-in user
--    update any post row — needed for liked_by array likes, but it also
--    allowed editing other people's content. The trigger keeps likes
--    working while rejecting non-owner changes to everything except
--    likes_count / liked_by / views_count, and enforces the 5-minute
--    owner edit window server-side.
-- 4. increment_post_views RPC (SECURITY DEFINER) for honest view counts.
-- 5. Storage hardening for social media buckets: hard size caps +
--    MIME allowlists + own-folder write policies (previously
--    post-images / reel-media / community-images / community-videos
--    had NO limits and NO upload policies at all).
--    Images < 5 MB, videos <= 15 MB (duration <= 60 s is enforced by
--    the media-upload edge function's byte-level validation).

-- ---------------------------------------------------------------------------
-- 1. social_messages media / token / poll / views columns
-- ---------------------------------------------------------------------------
alter table public.social_messages
  add column if not exists image_url text,
  add column if not exists video_url text,
  add column if not exists media_type text,
  add column if not exists media_width integer,
  add column if not exists media_height integer,
  add column if not exists video_duration_ms integer,
  add column if not exists token_mint text,
  add column if not exists poll jsonb,
  add column if not exists views_count integer not null default 0;

alter table public.social_messages
  drop constraint if exists social_messages_media_type_check;
alter table public.social_messages
  add constraint social_messages_media_type_check
  check (media_type is null or media_type in ('image', 'video'));

create index if not exists social_messages_feed_idx
  on public.social_messages (channel, created_at desc);
create index if not exists social_messages_reply_to_idx
  on public.social_messages (reply_to) where reply_to is not null;
create index if not exists social_messages_repost_of_idx
  on public.social_messages (repost_of) where repost_of is not null;

-- ---------------------------------------------------------------------------
-- 2. Poll votes
-- ---------------------------------------------------------------------------
create table if not exists public.social_poll_votes (
  post_id uuid not null references public.social_messages (id) on delete cascade,
  user_id uuid not null,
  option_idx integer not null check (option_idx >= 0 and option_idx < 6),
  created_at timestamptz not null default now(),
  primary key (post_id, user_id)
);

alter table public.social_poll_votes enable row level security;

drop policy if exists social_poll_votes_public_read on public.social_poll_votes;
create policy social_poll_votes_public_read on public.social_poll_votes
  for select to anon, authenticated
  using (true);

drop policy if exists social_poll_votes_own_insert on public.social_poll_votes;
create policy social_poll_votes_own_insert on public.social_poll_votes
  for insert to authenticated
  with check (user_id = auth.uid());

drop policy if exists social_poll_votes_own_update on public.social_poll_votes;
create policy social_poll_votes_own_update on public.social_poll_votes
  for update to authenticated
  using (user_id = auth.uid())
  with check (user_id = auth.uid());

drop policy if exists social_poll_votes_own_delete on public.social_poll_votes;
create policy social_poll_votes_own_delete on public.social_poll_votes
  for delete to authenticated
  using (user_id = auth.uid());

-- ---------------------------------------------------------------------------
-- 3. Guard trigger: non-owners may only touch likes/views columns;
--    owners may edit content/media/poll only within 5 minutes.
--    auth.uid() is null for service_role / SQL console — those bypass.
-- ---------------------------------------------------------------------------
create or replace function public.social_messages_update_guard()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  actor uuid := auth.uid();
begin
  if actor is null then
    return new;
  end if;

  if actor <> old.user_id then
    -- Non-owner: likes + views only. Anything else is rejected.
    if new.content is distinct from old.content
       or new.image_url is distinct from old.image_url
       or new.video_url is distinct from old.video_url
       or new.media_type is distinct from old.media_type
       or new.media_width is distinct from old.media_width
       or new.media_height is distinct from old.media_height
       or new.video_duration_ms is distinct from old.video_duration_ms
       or new.token_mint is distinct from old.token_mint
       or new.poll is distinct from old.poll
       or new.username is distinct from old.username
       or new.avatar_url is distinct from old.avatar_url
       or new.channel is distinct from old.channel
       or new.reply_to is distinct from old.reply_to
       or new.repost_of is distinct from old.repost_of
       or new.quoted_post_id is distinct from old.quoted_post_id
       or new.user_id is distinct from old.user_id
       or new.created_at is distinct from old.created_at then
      raise exception 'social_messages: only the author can edit this post';
    end if;
    return new;
  end if;

  -- Owner: content/media/poll edits only inside the 5-minute window.
  if (new.content is distinct from old.content
      or new.image_url is distinct from old.image_url
      or new.video_url is distinct from old.video_url
      or new.media_type is distinct from old.media_type
      or new.token_mint is distinct from old.token_mint
      or new.poll is distinct from old.poll)
     and old.created_at < now() - interval '5 minutes' then
    raise exception 'social_messages: posts can only be edited within 5 minutes of posting';
  end if;

  return new;
end;
$$;

drop trigger if exists social_messages_update_guard_trg on public.social_messages;
create trigger social_messages_update_guard_trg
  before update on public.social_messages
  for each row execute function public.social_messages_update_guard();

-- ---------------------------------------------------------------------------
-- 4. View counter RPC
-- ---------------------------------------------------------------------------
create or replace function public.increment_post_views(p_post_id uuid)
returns integer
language sql
security definer
set search_path = public
as $$
  update public.social_messages
     set views_count = views_count + 1
   where id = p_post_id
  returning views_count;
$$;

grant execute on function public.increment_post_views(uuid) to anon, authenticated;

-- ---------------------------------------------------------------------------
-- 5. Storage hardening: caps + MIME allowlists + own-folder policies
-- ---------------------------------------------------------------------------
update storage.buckets
   set file_size_limit = 5242880,
       allowed_mime_types = array['image/jpeg', 'image/png', 'image/webp', 'image/gif']
 where id in ('post-images', 'community-images');

update storage.buckets
   set file_size_limit = 15728640,
       allowed_mime_types = array['video/mp4', 'video/quicktime', 'video/webm']
 where id in ('reel-media', 'community-videos');

-- Own-folder writes for the four social media buckets. Public read
-- (buckets are public; the SELECT policy also enables storage API reads).
drop policy if exists "social-media public read" on storage.objects;
create policy "social-media public read" on storage.objects
  for select to public
  using (bucket_id in ('post-images', 'reel-media', 'community-images', 'community-videos'));

drop policy if exists "social-media user upload" on storage.objects;
create policy "social-media user upload" on storage.objects
  for insert to authenticated
  with check (
    bucket_id in ('post-images', 'reel-media', 'community-images', 'community-videos')
    and (storage.foldername(name))[1] = (auth.uid())::text
  );

drop policy if exists "social-media user update" on storage.objects;
create policy "social-media user update" on storage.objects
  for update to authenticated
  using (
    bucket_id in ('post-images', 'reel-media', 'community-images', 'community-videos')
    and (storage.foldername(name))[1] = (auth.uid())::text
  )
  with check (
    bucket_id in ('post-images', 'reel-media', 'community-images', 'community-videos')
    and (storage.foldername(name))[1] = (auth.uid())::text
  );

drop policy if exists "social-media user delete" on storage.objects;
create policy "social-media user delete" on storage.objects
  for delete to authenticated
  using (
    bucket_id in ('post-images', 'reel-media', 'community-images', 'community-videos')
    and (storage.foldername(name))[1] = (auth.uid())::text
  );
