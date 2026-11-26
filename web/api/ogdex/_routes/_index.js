/**
 * GET /index — read the coin index (Supabase only, NO upstream fan-out).
 *   ?type=trending|unbonded|migrated|newpairs (default trending)
 *   ?limit=<default 100, max 500>
 *   ?cursor=<opaque, from a previous response's nextCursor>
 * -> {type, count, total, rows: ScreenerRow[], nextCursor, indexedAt, counts}
 * Rows are the SAME shape /screener returns, plus lastScanAt, score, state.
 * If the tables don't exist yet (pre-deploy), HTTP 503 {error: "index not
 * built yet"} — never fake rows.
 */
import { send, cache } from "../_lib.js";
import { makeStore, toScreenerRow, encodeCursor, decodeCursor, TYPE_TO_STATE } from "../_indexer.js";

export default async function handler(req, res) {
  const url = new URL(req.url, "http://x");
  const type = url.searchParams.get("type") || "trending";
  const state = TYPE_TO_STATE[type];
  if (!state) return send(res, 400, { error: `unknown type ${type}` });
  const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 100, 1), 500);
  const offset = decodeCursor(url.searchParams.get("cursor") || "");
  cache(res, 15, 45);
  try {
    const store = makeStore();
    const { rows, total } = await store.getRows({ state, limit, offset });
    const counts = await store.counts().catch(() => null);
    const lastRun = await store.getState("last_run").catch(() => null);
    const nextOffset = offset + rows.length;
    return send(res, 200, {
      type, count: rows.length, total,
      rows: rows.map(toScreenerRow),
      nextCursor: nextOffset < total ? encodeCursor(nextOffset) : null,
      indexedAt: lastRun?.at || rows[0]?.last_seen_at || null,
      counts: counts ? { trending: counts.trending, unbonded: counts.bonding, migrated: counts.graduated, newpairs: counts.new } : null,
    });
  } catch (e) {
    if (e?.code === "NOT_BUILT" || e?.code === "NO_STORE") {
      return send(res, 503, { error: "index not built yet", detail: String(e?.message || e) });
    }
    console.error("index error:", e);
    return send(res, 500, { error: String(e?.message || e) });
  }
}
