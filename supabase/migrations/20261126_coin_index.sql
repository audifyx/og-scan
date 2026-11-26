-- OrbitX coin index (2026-11-26): a durable, enumerated coin universe so the
-- feeds stop being a per-request live fan-out.
--
-- TARGET PROJECT: fnwr (fnwrvcrrihkucwomszzk) — the project the live Render
-- service `orbitx-platform-api` points at via SUPABASE_URL. NOT iboj.
-- (ogdex.js falls back to iboj only when SUPABASE_URL is unset; on Render
-- and Vercel it is set to fnwr.)
--
-- Tables:
--   ox_coin_index — one row per mint, state = which feed it belongs to.
--   ox_index_state — per-source pagination cursors + last-run timestamps,
--     so the chunk worker (web/api/ogdex/_routes/_index-run.js) can sweep
--     the whole universe a bounded chunk at a time with no always-on process.
--
-- Writes go through the service-role key only (PostgREST, bypasses RLS).
-- RLS is enabled with NO permissive policies, same as the 20261110
-- telegram tables. Reads from the API also use the service role.
-- Idempotent: safe to re-apply.
--
-- SCHEDULER (not part of this file's active DDL — see bottom):
--   pg_cron + pg_net are AVAILABLE on fnwr (1.6.4 / 0.20.4) but NOT
--   installed. Enable them, then run the commented block at the bottom
--   (or the equivalent in the SQL editor) to call ?path=index-run every
--   5 minutes. Vercel daily cron (web/vercel.json) is only a fallback —
--   one run/day cannot keep an index live.

create table if not exists public.ox_coin_index (
  mint text primary key,
  state text not null check (state in ('trending', 'bonding', 'graduated', 'new')),
  name text,
  symbol text,
  icon text,
  price_usd numeric,
  mcap numeric,
  fdv numeric,
  liquidity numeric,
  holders integer,
  volume_24h numeric,
  buys_24h integer,
  sells_24h integer,
  change_24h numeric,
  change_1h numeric,
  bonding_pct numeric,
  pool_address text,
  dex_id text,
  created_at timestamptz,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  last_scan_at timestamptz,
  score numeric,
  verdict text,
  stale boolean not null default false,
  raw jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

create index if not exists ox_coin_index_state_seen_idx
  on public.ox_coin_index (state, last_seen_at desc)
  where (not stale);
create index if not exists ox_coin_index_last_scan_idx
  on public.ox_coin_index (last_scan_at asc nulls first)
  where (not stale);
create index if not exists ox_coin_index_score_idx
  on public.ox_coin_index (score desc nulls last)
  where (state = 'trending' and not stale);

create table if not exists public.ox_index_state (
  key text primary key,
  value jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

alter table public.ox_coin_index enable row level security;
alter table public.ox_index_state enable row level security;
-- No permissive policies: service-role key only (bypasses RLS).

-- ── Scheduler (OPTIONAL — run separately, after enabling extensions) ────────
-- In the Supabase SQL editor (fnwr project), first:
--   create extension if not exists pg_cron;
--   create extension if not exists pg_net;
-- Then schedule the chunk worker every 5 minutes. The worker is guarded by
-- CRON_SECRET (same secret as the alerts-run cron); put the live value in
-- place of <CRON_SECRET>, and the live base URL in place of the Render URL
-- (Render sleeps on free tier — first hit after idle can take ~50s to wake;
-- pg_cron's HTTP call has no retry, so a missed wake is just a missed chunk
-- and the next run picks up the cursor where it stopped).
--
--   select cron.schedule(
--     'ox-index-run',
--     '*/5 * * * *',
--     $$
--     select net.http_post(
--       url := 'https://orbitx-platform-api.onrender.com/api/ogdex/index-run',
--       headers := jsonb_build_object(
--         'Content-Type', 'application/json',
--         'Authorization', 'Bearer <CRON_SECRET>'
--       ),
--       body := '{}'::jsonb
--     );
--     $$
--   );
--
-- To stop: select cron.unschedule('ox-index-run');
-- To inspect: select * from cron.job where jobname = 'ox-index-run';
