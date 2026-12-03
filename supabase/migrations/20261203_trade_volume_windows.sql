-- Leaderboard timeframes (More idea 1001, 2026-12-03): add 24h and
-- 7d windows to the volume board view alongside 30d/all-time.
-- New columns append at the end (CREATE OR REPLACE VIEW requirement).
CREATE OR REPLACE VIEW public.user_trade_volume AS
SELECT
  t.wallet_address,
  t.user_id,
  p.username,
  p.display_name,
  p.avatar_url,
  COUNT(*) FILTER (WHERE t.created_at >= now() - interval '30 days') AS trade_count_30d,
  COALESCE(SUM(t.usd_amount) FILTER (WHERE t.created_at >= now() - interval '30 days'), 0) AS volume_usd_30d,
  COUNT(*) AS trade_count_all,
  COALESCE(SUM(t.usd_amount), 0) AS volume_usd_all,
  MAX(t.created_at) AS last_trade_at,
  COUNT(*) FILTER (WHERE t.created_at >= now() - interval '24 hours') AS trade_count_24h,
  COALESCE(SUM(t.usd_amount) FILTER (WHERE t.created_at >= now() - interval '24 hours'), 0) AS volume_usd_24h,
  COUNT(*) FILTER (WHERE t.created_at >= now() - interval '7 days') AS trade_count_7d,
  COALESCE(SUM(t.usd_amount) FILTER (WHERE t.created_at >= now() - interval '7 days'), 0) AS volume_usd_7d
FROM public.user_trades t
LEFT JOIN public.profiles p ON p.user_id = t.user_id
GROUP BY t.wallet_address, t.user_id, p.username, p.display_name, p.avatar_url;

GRANT SELECT ON public.user_trade_volume TO anon, authenticated;
