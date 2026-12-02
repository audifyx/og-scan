-- DM media lockdown (2026-12-02): bring dm-media to the same standard
-- as the social buckets (20261202_social_media*.sql).
--
-- The media-upload edge function (scope "dm") is now the only write
-- path for DM photos, videos and voice notes: it sniffs magic bytes +
-- structure and enforces caps server-side (images <5 MB, videos
-- <=15 MB / <=60 s, voice notes <=5 MB) before writing with the
-- service role under a server-generated name. The app routes all DM
-- uploads through it (orbitx-mobile commit ddb651e).
--
-- Bucket allowed_mime_types only checks the DECLARED content type, so
-- a direct client upload could still sneak a mislabeled file past the
-- bucket checks. Remove the client INSERT policy entirely (service
-- role bypasses RLS, so the edge function is unaffected). Public read
-- stays (existing DM photo messages keep displaying). Own-folder
-- DELETE is added so users can remove their own media.
update storage.buckets
set file_size_limit = 15728640,
    allowed_mime_types = array[
      'image/jpeg', 'image/png', 'image/webp', 'image/gif',
      'video/mp4', 'video/quicktime', 'video/webm',
      'audio/mp4', 'audio/aac', 'audio/mpeg', 'audio/ogg'
    ]
where id = 'dm-media';

drop policy if exists "dm-media user upload" on storage.objects;

drop policy if exists "dm-media own delete" on storage.objects;
create policy "dm-media own delete" on storage.objects
  for delete to authenticated
  using (bucket_id = 'dm-media' and (storage.foldername(name))[1] = (auth.uid())::text);
