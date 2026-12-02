/**
 * POST/GET /index-run — one bounded indexer chunk (see _indexer.js).
 * Triggered by pg_cron every 5 min (primary) or the daily Vercel cron
 * (fallback). Each invocation does a bounded amount of work and persists
 * cursors in ox_index_state, so repeated invocations sweep the universe.
 *
 * Auth: CRON_SECRET (same secret as alerts-run) — header only, no ?secret=.
 *   Authorization: Bearer <secret>  |  x-cron-secret: <secret>
 *
 * Query knobs (all optional, all bounded):
 *   ?pages=<GT dex-pool pages for bonding+graduated, default 3, max 5>
 *   ?gtpages=<GT pages for new+trending, default 2, max 5>
 *   ?scans=<full re-scans of stalest coins, default 6, max 15>
 *   ?nojup=1  (skip the Jupiter calls this run)
 * -> {ok, at, upserted, scanned, scanFailed, ratelimited, errors, sources, ms}
 */
import { send } from "../_lib.js";
import { runIndexChunk } from "../_indexer.js";

const clamp = (v, dflt, max) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return dflt;
  return Math.min(Math.floor(n), max);
};

export default async function handler(req, res) {
  // Cron / worker secret required — header only (no ?secret= — leaks to access logs).
  // Same pattern as the other cron routes (_live-agents.js, _orbitx-calls.js):
  // Vercel Cron sends x-vercel-cron / vercel-cron UA and no secret, so that
  // header counts as authorized; anything else needs the Bearer secret.
  // (alerts-run takes secret-only, which is why its Vercel cron entry can
  // never fire — index-run must not repeat that mistake.)
  const secret = process.env.CRON_SECRET || process.env.OXW_WORKER_SECRET || "";
  const fromVercel = Boolean(req.headers["x-vercel-cron"]) ||
    String(req.headers["user-agent"] || "").includes("vercel-cron");
  const hdr = req.headers["authorization"] || req.headers["x-cron-secret"] || req.headers["x-oxw-worker-secret"] || "";
  const bearer = String(hdr).replace(/^Bearer\s+/i, "").trim();
  if (!fromVercel && (!secret || bearer !== secret)) {
    return send(res, 401, { ok: false, error: "unauthorized" });
  }
  const url = new URL(req.url, "http://x");
  const budget = {
    bondingPages: clamp(url.searchParams.get("pages"), 3, 5),
    graduatedPages: clamp(url.searchParams.get("pages"), 3, 5),
    gtNewPages: clamp(url.searchParams.get("gtpages"), 2, 5),
    gtTrendingPages: clamp(url.searchParams.get("gtpages"), 2, 5),
    jupTopTraded: url.searchParams.get("nojup") !== "1",
    jupRecent: url.searchParams.get("nojup") !== "1",
    scanCount: clamp(url.searchParams.get("scans"), 6, 15),
    staleDays: 7,
  };
  try {
    const summary = await runIndexChunk({ budget });
    return send(res, 200, summary);
  } catch (e) {
    if (e?.code === "NOT_BUILT") {
      return send(res, 503, { ok: false, error: "index not built yet", detail: "apply supabase/migrations/20261126_coin_index.sql to fnwr first" });
    }
    console.error("index-run error:", e);
    return send(res, 500, { ok: false, error: String(e?.message || e) });
  }
}
