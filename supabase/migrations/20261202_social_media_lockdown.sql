-- Social media lockdown follow-up (2026-12-02).
--
-- The media-upload edge function is the only sanctioned write path for
-- social post media: it sniffs magic bytes and enforces size/duration
-- caps server-side before writing with the service role. Bucket
-- allowed_mime_types only checks the DECLARED content type, so a direct
-- client upload could still sneak a mislabeled file past the bucket
-- checks. Remove client INSERT/UPDATE on the social media buckets
-- entirely (service role bypasses RLS, so the edge function is
-- unaffected). Own-folder DELETE stays so users can remove their media.
drop policy if exists "social-media user upload" on storage.objects;
drop policy if exists "social-media user update" on storage.objects;
