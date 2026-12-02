/**
 * OrbitX coin indexer — the durable coin universe behind /index.
 *
 * Problem it solves: every feed endpoint (/screener, /signals, …) is a
 * per-request live fan-out with a short HTTP cache. There is no enumerated
 * universe, so the app can never show "all bonding coins" or pre-scanned
 * rows — it only ever sees the first page of each upstream.
 *
 * Design (fits the existing stack — no new servers, no paid services,
 * no always-on process):
 *   - ONE invocation of runIndexChunk() does a BOUNDED amount of work:
 *     a few pages from each source + re-scan of a few stalest coins.
 *   - Pagination cursors + last-run timestamps persist in ox_index_state,
 *     so repeated invocations sweep the whole universe.
 *   - Triggered by ?path=index-run (CRON_SECRET-guarded, like alerts-run),
 *     driven by pg_cron every 5 min (primary) or the daily Vercel cron
 *     (fallback — see supabase/migrations/20261126_coin_index.sql).
 *
 * Rate-limit reality (measured live 2026-11-26, re-measured 2026-12-02):
 *   - pump.fun frontend API is DEAD for servers: /coins returns 404
 *     "Cannot GET" (Cloudflare challenge on other paths) since Sep 2026.
 *     Bonding/graduated enumeration therefore comes from GeckoTerminal
 *     DEX pools: dexes/pump-fun/pools = still-on-the-curve coins,
 *     dexes/pumpswap/pools = graduated coins (same split the screener's
 *     DexScreener fallback relies on).
 *   - GeckoTerminal: 20/page, free depth cap = pages 1-10 (page 11+
 *     returns 401), 429 after ~4-5 rapid calls; >=2s gaps. Cursors cycle
 *     pages 1-10; rows persist in the DB, so counts accumulate past one
 *     cycle's 200-pool window as rankings rotate.
 *   - Jupiter Lite: toptraded HARD cap 100 rows/call; /tokens/v2/recent
 *     returns the 30 newest launches (launchpad field included).
 *     Shared budget ~5 calls/10s — at most 2 calls/chunk here.
 *   - DexScreener search: max 30 pairs — enrichment only, NOT enumerable.
 * Every coin comes from a real source. Nothing is invented.
 *
 * Store: PostgREST against SUPABASE_URL (fnwr in production) by default.
 * If OX_INDEX_LOCAL_STORE is set to a file path, a JSON-file store with
 * the same interface is used instead — that is the validation harness
 * (same code path, no live writes).
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { SUPA_URL, SRK, jup, callFn, INTEL_FN } from "./_lib.js";
import { normToken, num } from "./_normalize.js";
import { getLabeledHolders } from "./_holders.js";
import {
  computeOrbitXTokenIntel,
  snapshotFromDexSources,
  toOgCompositeScore,
  verdictFromIntel,
} from "../../shared/orbitx-token-score.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── Tunables (per-chunk budgets — keep a chunk well under the 90s cap) ─
export const DEFAULT_BUDGET = {
  bondingPages: 3,       // GT pump-fun dex pools: 60 pools/chunk
  graduatedPages: 3,     // GT pumpswap dex pools: 60 pools/chunk
  gtNewPages: 2,         // 40 pools
  gtTrendingPages: 2,    // 40 pools
  jupTopTraded: true,    // 1 call, max 100 rows
  jupRecent: true,       // 1 call, 30 newest launches
  scanCount: 6,          // full re-scans of stalest coins
  staleDays: 7,
};
const GT_DELAY_MS = 3000; // 2s gaps still drew 429s mid-chunk (2026-12-02 smoke)
const GT_MAX_PAGE = 10; // free-tier depth cap: page 11+ returns 401
const GT_HDR = { Accept: "application/json;version=20230302" };

// Feed type (what the app asks for) -> index state (what is stored).
export const TYPE_TO_STATE = { trending: "trending", unbonded: "bonding", migrated: "graduated", newpairs: "new" };
const STATE_PRIORITY = { trending: 0, bonding: 1, graduated: 2, new: 3 };

// ── Stores ──────────────────────────────────────────────────────────────────
// Strip null/undefined fields before an upsert — except identity columns.
// A thin source (e.g. GeckoTerminal has no holders) must never null out a
// value a richer source (Jupiter scan) already stored. first_seen_at is
// never sent: on insert the DB default applies, on conflict it is untouched.
function stripNulls(row) {
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    if (v === null || v === undefined) continue;
    out[k] = v;
  }
  return out;
}

function pgHeaders(extra = {}) {
  return { apikey: SRK, Authorization: `Bearer ${SRK}`, "Content-Type": "application/json", ...extra };
}
function pgStore() {
  const base = `${SUPA_URL}/rest/v1`;
  async function req(path, opts = {}) {
    // NOTE: headers must MERGE — spreading opts after the auth headers
    // silently drops apikey/Authorization (that bug shipped 401s).
    const { headers: extra, ...rest } = opts;
    const r = await fetch(`${base}${path}`, { ...rest, headers: pgHeaders(extra) });
    return r;
  }
  return {
    kind: "postgres",
    async getState(key) {
      const r = await req(`/ox_index_state?key=eq.${encodeURIComponent(key)}&select=value`);
      if (r.status === 404) throw Object.assign(new Error("index not built yet"), { code: "NOT_BUILT" });
      if (!r.ok) throw new Error(`state get ${r.status}`);
      const rows = await r.json();
      return rows?.[0]?.value ?? null;
    },
    async setState(key, value) {
      const r = await req("/ox_index_state?on_conflict=key", {
        method: "POST",
        headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
        body: JSON.stringify({ key, value, updated_at: new Date().toISOString() }),
      });
      if (!r.ok) throw new Error(`state set ${r.status}: ${(await r.text()).slice(0, 200)}`);
    },
    async upsertRows(rows) {
      if (!rows.length) return 0;
      // One mint can appear several times in a batch (GT lists multiple
      // pools per token; Jupiter recent can repeat a launch). Postgres
      // rejects ON CONFLICT DO UPDATE touching a row twice in one command
      // (21000), so dedupe by mint first — keep the deepest-liquidity row.
      const byMint = new Map();
      for (const r of rows) {
        const prev = byMint.get(r.mint);
        if (!prev || (Number(r.liquidity) || 0) > (Number(prev.liquidity) || 0)) byMint.set(r.mint, r);
      }
      rows = [...byMint.values()];
      // Graduation is sticky: a coin seen on pumpswap HAS graduated, and
      // later trending/new/bonding sightings must not restamp it out of the
      // migrated section (that churn capped migrated ~185 live). Force
      // state back to graduated for mints already graduated; fresh
      // price/volume from the incoming row still lands.
      const nonGrad = rows.filter((r) => r.state !== "graduated");
      if (nonGrad.length) {
        const inList = nonGrad.map((r) => `"${r.mint}"`).join(",");
        const gr = await req(`/ox_coin_index?select=mint&state=eq.graduated&mint=in.(${encodeURIComponent(inList)})`);
        if (gr.ok) {
          const gradSet = new Set((await gr.json()).map((x) => x.mint));
          for (const r of rows) if (gradSet.has(r.mint)) { r.state = "graduated"; r.bonding_pct = 100; }
        }
      }
      let n = 0;
      for (let i = 0; i < rows.length; i += 50) {
        // PostgREST bulk insert requires EVERY object in a batch to have
        // the SAME keys (PGRST102) — stripNulls gives rows different key
        // sets, so pad each chunk to the union of its keys with nulls.
        const rawChunk = rows.slice(i, i + 50).map(stripNulls);
        const keys = [...new Set(rawChunk.flatMap((r) => Object.keys(r)))];
        const chunk = rawChunk.map((r) => Object.fromEntries(keys.map((k) => [k, r[k] ?? null])));
        const r = await req("/ox_coin_index?on_conflict=mint", {
          method: "POST",
          headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
          body: JSON.stringify(chunk),
        });
        if (r.status === 404) throw Object.assign(new Error("index not built yet"), { code: "NOT_BUILT" });
        if (!r.ok) throw new Error(`upsert ${r.status}: ${(await r.text()).slice(0, 200)}`);
        n += chunk.length;
      }
      return n;
    },
    async stalest(limit) {
      const r = await req(`/ox_coin_index?select=mint,state,last_scan_at&stale=eq.false&order=last_scan_at.asc.nullsfirst&limit=${limit * 3}`);
      if (r.status === 404) throw Object.assign(new Error("index not built yet"), { code: "NOT_BUILT" });
      if (!r.ok) throw new Error(`stalest ${r.status}`);
      const rows = await r.json();
      return rows
        .sort((a, b) => (STATE_PRIORITY[a.state] ?? 9) - (STATE_PRIORITY[b.state] ?? 9) ||
          (new Date(a.last_scan_at || 0) - new Date(b.last_scan_at || 0)))
        .slice(0, limit);
    },
    async counts() {
      const out = {};
      for (const s of ["trending", "bonding", "graduated", "new"]) {
        const r = await req(`/ox_coin_index?state=eq.${s}&stale=eq.false&select=mint`, {
          headers: { Prefer: "count=exact", Range: "0-0" },
        });
        if (r.status === 404) throw Object.assign(new Error("index not built yet"), { code: "NOT_BUILT" });
        if (!r.ok) throw new Error(`counts ${r.status}`);
        const cr = r.headers.get("content-range") || "*/0";
        out[s] = Number(cr.split("/")[1]) || 0;
      }
      return out;
    },
    async scannedSince(iso) {
      const r = await req(`/ox_coin_index?last_scan_at=gte.${encodeURIComponent(iso)}&select=mint`, {
        headers: { Prefer: "count=exact", Range: "0-0" },
      });
      if (r.status === 404) throw Object.assign(new Error("index not built yet"), { code: "NOT_BUILT" });
      if (!r.ok) throw new Error(`scannedSince ${r.status}`);
      const cr = r.headers.get("content-range") || "*/0";
      return Number(cr.split("/")[1]) || 0;
    },
    async markStale(olderThanIso) {
      const r = await req(`/ox_coin_index?last_seen_at=lt.${encodeURIComponent(olderThanIso)}&stale=eq.false`, {
        method: "PATCH",
        headers: { Prefer: "return=minimal" },
        body: JSON.stringify({ stale: true }),
      });
      if (!r.ok) throw new Error(`markStale ${r.status}`);
    },
    async getRows({ state, limit, offset }) {
      const q = `select=*&state=eq.${state}&stale=eq.false&order=last_seen_at.desc&limit=${limit}&offset=${offset}`;
      const r = await req(`/ox_coin_index?${q}`, { headers: { Prefer: "count=exact" } });
      if (r.status === 404) throw Object.assign(new Error("index not built yet"), { code: "NOT_BUILT" });
      if (!r.ok) throw new Error(`getRows ${r.status}`);
      const cr = r.headers.get("content-range") || "*/0";
      return { rows: await r.json(), total: Number(cr.split("/")[1]) || 0 };
    },
  };
}

function jsonStore(path) {
  function load() {
    if (!existsSync(path)) return { rows: {}, state: {} };
    try { return JSON.parse(readFileSync(path, "utf8")); } catch { return { rows: {}, state: {} }; }
  }
  function save(db) { writeFileSync(path, JSON.stringify(db)); }
  return {
    kind: "json",
    async getState(key) { return load().state[key] ?? null; },
    async setState(key, value) { const db = load(); db.state[key] = value; save(db); },
    async upsertRows(rows) {
      const db = load(); const now = new Date().toISOString();
      for (const r of rows) {
        const prev = db.rows[r.mint];
        const clean = stripNulls(r);
        // Graduation is sticky (parity with the Postgres store).
        if (prev?.state === "graduated" && clean.state !== "graduated") { clean.state = "graduated"; clean.bonding_pct = 100; }
        db.rows[r.mint] = { ...prev, ...clean, first_seen_at: prev?.first_seen_at || r.first_seen_at || now, updated_at: now };
      }
      save(db); return rows.length;
    },
    async stalest(limit) {
      const rows = Object.values(load().rows).filter((r) => !r.stale);
      return rows.sort((a, b) => (STATE_PRIORITY[a.state] ?? 9) - (STATE_PRIORITY[b.state] ?? 9) ||
        (new Date(a.last_scan_at || 0) - new Date(b.last_scan_at || 0))).slice(0, limit);
    },
    async counts() {
      const out = { trending: 0, bonding: 0, graduated: 0, new: 0 };
      for (const r of Object.values(load().rows)) if (!r.stale && out[r.state] !== undefined) out[r.state]++;
      return out;
    },
    async scannedSince(iso) {
      return Object.values(load().rows).filter((r) => r.last_scan_at && r.last_scan_at >= iso).length;
    },
    async markStale(olderThanIso) {
      const db = load();
      for (const r of Object.values(db.rows)) if (!r.stale && r.last_seen_at < olderThanIso) r.stale = true;
      save(db);
    },
    async getRows({ state, limit, offset }) {
      const rows = Object.values(load().rows)
        .filter((r) => r.state === state && !r.stale)
        .sort((a, b) => new Date(b.last_seen_at) - new Date(a.last_seen_at));
      return { rows: rows.slice(offset, offset + limit), total: rows.length };
    },
  };
}

export function makeStore() {
  if (process.env.OX_INDEX_LOCAL_STORE) return jsonStore(process.env.OX_INDEX_LOCAL_STORE);
  if (!SUPA_URL || !SRK) throw Object.assign(new Error("index store not configured (SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY)"), { code: "NO_STORE" });
  return pgStore();
}

// ── Source normalizers (same fields as _screener.js normGecko —
//    those are not exported, so the mapping is duplicated here and kept small) ─
function mintFromGtId(id) {
  if (!id || typeof id !== "string") return null;
  const i = id.indexOf("_");
  return i >= 0 ? id.slice(i + 1) : null;
}
function normGtRow(item, tokenMap, state, now, bondingPct = null) {
  if (!item) return null;
  const a = item.attributes || {};
  const rel = item.relationships || {};
  const baseTokenId = rel.base_token?.data?.id;
  const bt = tokenMap[baseTokenId] || {};
  const mint = bt.address || mintFromGtId(baseTokenId);
  if (!mint) return null;
  return {
    mint, state, name: bt.name || (a.name || "").split(" / ")[0].trim() || null,
    symbol: bt.symbol || (a.name || "").split(" / ")[0].trim() || null,
    icon: bt.image_url || null,
    price_usd: num(a.base_token_price_usd), mcap: num(a.market_cap_usd ?? a.fdv_usd), fdv: num(a.fdv_usd),
    liquidity: num(a.reserve_in_usd), holders: null, volume_24h: num(a.volume_usd?.h24),
    buys_24h: num(a.transactions?.h24?.buys), sells_24h: num(a.transactions?.h24?.sells),
    change_24h: num(a.price_change_percentage?.h24), change_1h: num(a.price_change_percentage?.h1),
    // GT cannot see the bonding curve: bonding_pct stays null (unknown,
    // never 0) except graduated, where 100 is true by definition.
    bonding_pct: bondingPct, pool_address: a.address || mintFromGtId(item.id) || null, dex_id: "geckoterminal",
    created_at: a.pool_created_at || null, last_seen_at: now,
    raw: { source: "geckoterminal", pool: item.id || null },
  };
}
function normJupRow(t, now) {
  const r = normToken(t, "24h");
  if (!r || !r.mint) return null;
  return {
    mint: r.mint, state: "trending", name: r.name || null, symbol: r.symbol || null, icon: r.icon || null,
    price_usd: r.priceUsd, mcap: r.mcap, fdv: r.fdv, liquidity: r.liquidity,
    holders: r.holderCount, volume_24h: r.volume, buys_24h: r.numBuys, sells_24h: r.numSells,
    change_24h: r.change24h, change_1h: r.change1h, bonding_pct: null,
    pool_address: r.firstPool?.id || null, dex_id: "jupiter",
    created_at: r.createdAt || null, last_seen_at: now,
    raw: { source: "jupiter", organicScore: r.organicScore ?? null, isVerified: !!r.isVerified },
  };
}

// ── Source fetchers (each returns {rows, ratelimited, error}) ───────────────
// path is a GT pools path: "new_pools", "trending_pools", or
// "dexes/<dex-id>/pools" (pump-fun = bonding, pumpswap = graduated).
async function fetchGtPage(path, page) {
  const url = `https://api.geckoterminal.com/api/v2/networks/solana/${path}?page=${page}&include=base_token`;
  try {
    const r = await fetch(url, { headers: GT_HDR, signal: AbortSignal.timeout(15000) });
    if (r.status === 429) return { rows: [], tokenMap: {}, ratelimited: true };
    if (r.status === 401) return { rows: [], tokenMap: {}, depthCapped: true }; // free depth cap (page 11+)
    if (!r.ok) return { rows: [], tokenMap: {}, error: `gt ${path} ${r.status}` };
    const j = await r.json();
    const tokenMap = {};
    for (const inc of (j.included || [])) if (inc.type === "token") tokenMap[inc.id] = inc.attributes;
    return { rows: j.data || [], tokenMap };
  } catch (e) { return { rows: [], tokenMap: {}, error: `gt ${path} ${e.message}` }; }
}

// ── Full scan for one mint — SAME pipeline as /token (Solana path), minus
//    ATH (GeckoTerminal OHLCV x4 pools x3 timeframes — too heavy per coin)
//    and minus the live-trades backfill. Jupiter search + DexScreener +
//    og-scan-token + ogdex-intel-v2 + Helius holders backfill, same helpers. ─
export async function scanMint(mint) {
  const [jupArr, dexRaw, scan, intel] = await Promise.all([
    jup(`/tokens/v2/search?query=${mint}`).catch(() => null),
    fetch(`https://api.dexscreener.com/latest/dex/tokens/${mint}`, { headers: { Accept: "application/json" } })
      .then((r) => (r.ok ? r.json() : null)).catch(() => null),
    callFn("og-scan-token", { query: mint }).catch(() => null),
    callFn(INTEL_FN, { mint }).catch(() => null),
  ]);
  const jupRaw = Array.isArray(jupArr) ? (jupArr.find((t) => (t.id || t.mint) === mint) || null) : null;
  let token = normToken(jupRaw, "24h");
  const pairs = (dexRaw?.pairs || []).filter((p) => p.baseToken?.address === mint);
  const best = [...pairs].sort((a, b) => (num(b.liquidity?.usd) || 0) - (num(a.liquidity?.usd) || 0))[0] || null;
  if (best) {
    const dexPrice = num(best.priceUsd);
    if (!token) {
      token = {
        mint, name: best.baseToken?.name || null, symbol: best.baseToken?.symbol || null,
        icon: best.info?.imageUrl || null, priceUsd: dexPrice, mcap: num(best.marketCap),
        fdv: num(best.fdv), liquidity: num(best.liquidity?.usd), volume: num(best.volume?.h24),
        change5m: num(best.priceChange?.m5), change1h: num(best.priceChange?.h1),
        change6h: num(best.priceChange?.h6), change24h: num(best.priceChange?.h24),
        holderCount: null, isVerified: false,
        createdAt: best.pairCreatedAt ? new Date(best.pairCreatedAt).toISOString() : null,
        firstPool: best.pairAddress ? { id: best.pairAddress } : null,
        audit: { mintAuthorityDisabled: null, freezeAuthorityDisabled: null },
        stats: { "5m": {}, "1h": {}, "6h": {}, "24h": {} },
      };
    } else {
      const trustDex = token.priceUsd == null || (dexPrice != null && dexPrice > 0 && token.priceUsd > 0 &&
        dexPrice / token.priceUsd < 3 && dexPrice / token.priceUsd > 0.33);
      if (token.priceUsd == null && dexPrice != null) token.priceUsd = dexPrice;
      if (!token.volume) token.volume = num(best.volume?.h24);
      if (!token.liquidity) token.liquidity = num(best.liquidity?.usd);
      if (!token.mcap && trustDex) token.mcap = num(best.marketCap);
      if (!token.fdv && trustDex) token.fdv = num(best.fdv);
      if (token.change24h == null) token.change24h = num(best.priceChange?.h24);
      if (token.change1h == null) token.change1h = num(best.priceChange?.h1);
      if (!token.icon) token.icon = best.info?.imageUrl || null;
      if (!token.firstPool?.id) token.firstPool = { id: best.pairAddress };
    }
  }
  if (!token) return null; // unknown to Jupiter AND DexScreener — nothing honest to store
  const scanMeta = scan?.token ?? null;
  if (scanMeta) {
    token.isVerified = token.isVerified || !!scanMeta.isVerifiedJup;
    if (!token.icon) token.icon = scanMeta.icon || scanMeta.image;
    if (!token.holderCount) token.holderCount = scanMeta.holderCount;
  }
  let intelOut = intel?.ok ? intel : null;
  if (!intelOut?.holders?.length) {
    try {
      const hb = await Promise.race([
        getLabeledHolders(mint, token?.priceUsd ?? null).catch(() => ({ holders: [] })),
        sleep(6500).then(() => ({ holders: [] })),
      ]);
      if (hb?.holders?.length) intelOut = { ...(intelOut || { ok: true }), ok: true, holders: hb.holders, holdersBackfilled: true, holdersSource: hb.source };
    } catch { /* holders stay empty */ }
  }
  const sampleLen = Array.isArray(intelOut?.holders) ? intelOut.holders.length : 0;
  const rawIntelCount = num(intelOut?.holderCount);
  const intelTotal = rawIntelCount != null && !(sampleLen > 0 && rawIntelCount === sampleLen && rawIntelCount <= 100) ? rawIntelCount : null;
  const holderCount = num(token?.holderCount) ?? num(scanMeta?.holderCount) ??
    num(intelOut?.safety?.totalHolders) ?? intelTotal ?? null;
  const flags = scan?.flags ?? null;
  const safety = intel?.safety ?? intelOut?.safety ?? null;
  const pairsMapped = pairs.slice(0, 5).map((p) => ({
    dex: p.dexId, address: p.pairAddress, priceUsd: num(p.priceUsd),
    liquidity: num(p.liquidity?.usd), volume24h: num(p.volume?.h24), change24h: num(p.priceChange?.h24),
    txnsBuys: p.txns?.h24?.buys || 0, txnsSells: p.txns?.h24?.sells || 0,
  }));
  let score = null, verdict = null;
  try {
    const intelScore = computeOrbitXTokenIntel(snapshotFromDexSources({
      mint, token, meta: { chain: "solana", createdAt: token.createdAt || null, holderCount, pairDexId: best?.dexId || null },
      safety, intel: intelOut || {}, flags: flags || {}, pairs: pairsMapped,
    }));
    score = toOgCompositeScore(intelScore, { isPumpFunClone: !!flags?.isPumpFun, tripleSourceCreatedAt: token.createdAt || null });
    verdict = verdictFromIntel(intelScore, flags || {});
    if (score != null && typeof score === "object") score = score.total ?? score.score ?? null;
  } catch { /* score stays null — scan data still stored */ }
  return {
    mint, name: token.name || null, symbol: token.symbol || null, icon: token.icon || null,
    price_usd: token.priceUsd ?? null, mcap: token.mcap ?? null, fdv: token.fdv ?? null,
    liquidity: token.liquidity ?? null, holders: holderCount,
    volume_24h: token.volume ?? null, buys_24h: token.numBuys ?? null, sells_24h: token.numSells ?? null,
    change_24h: token.change24h ?? null, change_1h: token.change1h ?? null,
    pool_address: best?.pairAddress || token.firstPool?.id || null, dex_id: best?.dexId || null,
    created_at: token.createdAt || null,
    score: typeof score === "number" ? score : null, verdict: verdict || null,
    last_scan_at: new Date().toISOString(),
    raw: { source: "scan", scanAt: new Date().toISOString(), safety: safety || null, flags: flags || null },
  };
}

// ── Chunk worker ────────────────────────────────────────────────────────────
export async function runIndexChunk(opts = {}) {
  const budget = { ...DEFAULT_BUDGET, ...(opts.budget || {}) };
  const store = opts.store || makeStore();
  const t0 = Date.now();
  const now = new Date().toISOString();
  const summary = { ok: true, at: now, upserted: 0, scanned: 0, scanFailed: 0, ratelimited: [], errors: [], sources: {} };

  // GT sources are swept ROUND-ROBIN (one page per source per round), not
  // source-by-source: on Render's shared egress IP the free GT quota often
  // allows only 2-3 calls before 429, and sequential sweeps starved the
  // later sources (pumpswap/new/trending) chunk after chunk (2026-12-02).
  // On 429 a source waits once (15s) and retries its page before giving up
  // for this chunk; cursors only advance on success, as before.
  async function sweepGtRoundRobin(specs) {
    const jobs = [];
    for (const s of specs) {
      const cur = (await store.getState(`cursor:${s.key}`)) || { page: 1 };
      let page = Number(cur.page) || 1;
      if (page < 1 || page > GT_MAX_PAGE) page = 1;
      jobs.push({ ...s, page, seen: 0, kept: 0, swept: false, limited: false, done: s.pages <= 0, retried: false });
    }
    const maxRounds = Math.max(0, ...jobs.map((j) => j.pages));
    for (let round = 0; round < maxRounds; round++) {
      for (const job of jobs) {
        if (job.done || round >= job.pages) continue;
        let res = await fetchGtPage(job.path, job.page);
        if (res.ratelimited && !job.retried) {
          job.retried = true;
          await sleep(15000);
          res = await fetchGtPage(job.path, job.page);
        }
        const { rows, tokenMap, ratelimited, depthCapped, error } = res;
        if (ratelimited) { job.limited = true; job.done = true; summary.ratelimited.push(job.key); continue; }
        if (depthCapped) { job.page = 1; job.swept = true; job.done = true; continue; }
        if (error) { summary.errors.push(`${job.key}: ${error}`); job.done = true; continue; }
        if (!rows.length) { job.page = 1; job.swept = true; job.done = true; continue; }
        const normed = rows.map((it) => normGtRow(it, tokenMap, job.state, now, job.bondingPct ?? null)).filter(Boolean);
        job.seen += rows.length; job.kept += normed.length;
        if (normed.length) summary.upserted += await store.upsertRows(normed);
        job.page += 1;
        if (job.page > GT_MAX_PAGE) { job.page = 1; job.swept = true; job.done = true; }
        await sleep(GT_DELAY_MS);
      }
    }
    const out = {};
    for (const job of jobs) {
      await store.setState(`cursor:${job.key}`, { page: job.page, updatedAt: now });
      if (job.swept) await store.setState(`last_sweep:${job.key}`, { at: now });
      out[job.key] = { seen: job.seen, kept: job.kept, page: job.page, swept: job.swept, ratelimited: job.limited };
    }
    return out;
  }

  // 1. Enumerate — bounded pages per source, cursors persist between runs.
  // pump.fun's own API is dead for servers, so bonding/graduated come from
  // GT DEX pools: pump-fun pools exist only while a coin is on the curve;
  // pumpswap pools exist only after graduation. GT free depth is pages
  // 1-10 (200 pools/source/cycle); rows persist for 7 days, so section
  // counts accumulate beyond one cycle as pool rankings rotate.
  const gtResults = await sweepGtRoundRobin([
    { key: "gt_pumpfun", path: "dexes/pump-fun/pools", state: "bonding", pages: budget.bondingPages },
    { key: "gt_pumpswap", path: "dexes/pumpswap/pools", state: "graduated", pages: budget.graduatedPages, bondingPct: 100 },
    { key: "gt_new_pools", path: "new_pools", state: "new", pages: budget.gtNewPages },
    { key: "gt_trending_pools", path: "trending_pools", state: "trending", pages: budget.gtTrendingPages },
  ]);
  summary.sources.gt_pumpfun = gtResults.gt_pumpfun;
  summary.sources.gt_pumpswap = gtResults.gt_pumpswap;
  summary.sources.gt_new = gtResults.gt_new_pools;
  summary.sources.gt_trending = gtResults.gt_trending_pools;
  if (budget.jupTopTraded) {
    try {
      const data = await jup("/tokens/v2/toptraded/24h?limit=100");
      const normed = (Array.isArray(data) ? data : []).map((t) => normJupRow(t, now)).filter(Boolean);
      summary.sources.jupiter_toptraded = { seen: Array.isArray(data) ? data.length : 0, kept: normed.length };
      if (normed.length) summary.upserted += await store.upsertRows(normed);
    } catch (e) {
      summary.sources.jupiter_toptraded = { seen: 0, kept: 0, error: String(e?.message || e) };
      summary.errors.push(`jupiter: ${e?.message || e}`);
    }
  }
  if (budget.jupRecent) {
    try {
      const data = await jup("/tokens/v2/recent");
      const rows = Array.isArray(data) ? data : [];
      // Newest launches: pump.fun ones are on the bonding curve (a rare
      // instant graduate is reclassified by the pumpswap sweep); other
      // launchpads land in "new". normJupRow stamps trending, so restamp.
      const normed = rows.map((t) => {
        const r = normJupRow(t, now);
        if (!r) return null;
        r.state = t.launchpad === "pump.fun" ? "bonding" : "new";
        return r;
      }).filter(Boolean);
      summary.sources.jupiter_recent = { seen: rows.length, kept: normed.length };
      if (normed.length) summary.upserted += await store.upsertRows(normed);
    } catch (e) {
      summary.sources.jupiter_recent = { seen: 0, kept: 0, error: String(e?.message || e) };
      summary.errors.push(`jupiter_recent: ${e?.message || e}`);
    }
  }

  // 2. Stale-mark (never delete): not seen in N days.
  try {
    await store.markStale(new Date(Date.now() - budget.staleDays * 864e5).toISOString());
  } catch (e) { summary.errors.push(`markStale: ${e?.message || e}`); }

  // 3. Auto-scan loop: stalest first, trending > bonding > graduated > new.
  try {
    const targets = await store.stalest(budget.scanCount);
    for (const t of targets) {
      try {
        const scanned = await scanMint(t.mint);
        if (scanned) {
          // Only non-null scan fields overwrite the indexed row (a thin
          // scan must not null out stored values); bonding_pct stays as
          // indexed — the scan does not know the curve. Raw is replaced
          // with fresh scan metadata (safety/flags).
          const patch = stripNulls(scanned);
          delete patch.bonding_pct;
          await store.upsertRows([{ ...patch, state: t.state, last_seen_at: now }]);
          summary.scanned++;
        } else summary.scanFailed++;
      } catch (e) { summary.scanFailed++; summary.errors.push(`scan ${t.mint.slice(0, 8)}: ${String(e?.message || e).slice(0, 120)}`); }
    }
  } catch (e) { summary.errors.push(`stalest: ${e?.message || e}`); }

  await store.setState("last_run", { at: now, upserted: summary.upserted, scanned: summary.scanned, ms: Date.now() - t0 });
  summary.ms = Date.now() - t0;
  return summary;
}

// ── Read shape: DB row -> ScreenerRow (same shape /screener returns) ─────────
export function toScreenerRow(r) {
  const raw = r.raw || {};
  return {
    mint: r.mint, name: r.name, symbol: r.symbol, icon: r.icon,
    priceUsd: r.price_usd, mcap: r.mcap, fdv: r.fdv, liquidity: r.liquidity,
    holders: r.holders, holderCount: r.holders,
    volume: r.volume_24h, buys: r.buys_24h, sells: r.sells_24h,
    changes: { "24h": r.change_24h, "1h": r.change_1h },
    change24h: r.change_24h, change1h: r.change_1h,
    bondingPct: r.bonding_pct, createdAt: r.created_at,
    poolAddress: r.pool_address, dexId: r.dex_id,
    lastScanAt: r.last_scan_at || null, score: r.score ?? null, state: r.state,
    firstSeenAt: r.first_seen_at || null,
    _source: raw.source || "index",
  };
}

// Opaque cursor: base64url of {o: offset}. Offset pagination is honest here —
// the index is a moving feed, and keyset cursors would silently drop rows
// whenever a newer coin lands mid-page. The offset is opaque to clients.
export function encodeCursor(offset) {
  return Buffer.from(JSON.stringify({ o: offset })).toString("base64url");
}
export function decodeCursor(cursor) {
  try {
    const o = JSON.parse(Buffer.from(String(cursor), "base64url").toString("utf8")).o;
    const n = Number(o);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
  } catch { return 0; }
}
