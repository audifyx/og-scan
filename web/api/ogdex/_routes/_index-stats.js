/**
 * GET /index/stats — index health, Supabase only (no upstream fan-out).
 * -> {counts: {trending, unbonded, migrated, newpairs}, total, lastRunAt,
 *     lastFullSweepAt, scannedLastHour}
 * If the tables don't exist yet (pre-deploy), HTTP 503 {error: "index not
 * built yet"} — never fake numbers.
 */
import { send, cache } from "../_lib.js";
import { makeStore } from "../_indexer.js";

export default async function handler(req, res) {
  cache(res, 15, 45);
  try {
    const store = makeStore();
    const counts = await store.counts();
    const lastRun = await store.getState("last_run").catch(() => null);
    const sweeps = {};
    for (const k of ["pump_bonding", "pump_graduated", "gt_new_pools", "gt_trending_pools"]) {
      sweeps[k] = await store.getState(`last_sweep:${k}`).catch(() => null);
    }
    const sweepTimes = Object.values(sweeps).map((s) => s?.at).filter(Boolean).sort();
    const scannedLastHour = await store.scannedSince(new Date(Date.now() - 3600e3).toISOString());
    const total = counts.trending + counts.bonding + counts.graduated + counts.new;
    return send(res, 200, {
      counts: { trending: counts.trending, unbonded: counts.bonding, migrated: counts.graduated, newpairs: counts.new },
      total,
      lastRunAt: lastRun?.at || null,
      lastFullSweepAt: sweepTimes.length ? sweepTimes[sweepTimes.length - 1] : null,
      scannedLastHour,
    });
  } catch (e) {
    if (e?.code === "NOT_BUILT" || e?.code === "NO_STORE") {
      return send(res, 503, { error: "index not built yet", detail: String(e?.message || e) });
    }
    console.error("index-stats error:", e);
    return send(res, 500, { error: String(e?.message || e) });
  }
}
