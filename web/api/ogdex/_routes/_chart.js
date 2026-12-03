import { send, cache } from "../_lib.js";

// OHLCV candles for the token's top liquidity pool, via GeckoTerminal (free, no key).
// Used by the price chart on the coin page. Returns ascending candles for lightweight-charts.
const GT = "https://api.geckoterminal.com/api/v2";

// chain -> GeckoTerminal network id
const NETWORK = {
  solana: "solana", ethereum: "eth", base: "base", bsc: "bsc",
  polygon: "polygon_pos", arbitrum: "arbitrum", avalanche: "avax", ton: "ton", tron: "tron", sui: "sui",
  robinhood: "robinhood", optimism: "optimism", blast: "blast", sonic: "sonic",
  berachain: "berachain", linea: "linea", scroll: "scroll", zksync: "zksync",
  mantle: "mantle", celo: "celo",
};

// app interval -> GeckoTerminal { timeframe, aggregate }
const TF = {
  "1m": { timeframe: "minute", aggregate: 1 },
  "5m": { timeframe: "minute", aggregate: 5 },
  "15m": { timeframe: "minute", aggregate: 15 },
  "1h": { timeframe: "hour", aggregate: 1 },
  "4h": { timeframe: "hour", aggregate: 4 },
  "1d": { timeframe: "day", aggregate: 1 },
};

async function gt(path) {
  const r = await fetch(`${GT}${path}`, { headers: { Accept: "application/json;version=20230302" } });
  if (!r.ok) {
    const err = new Error(`geckoterminal ${r.status}`);
    err.status = r.status;
    const ra = Number(r.headers.get("retry-after"));
    if (Number.isFinite(ra) && ra > 0) err.retryAfterSec = Math.min(ra, 300);
    throw err;
  }
  return r.json();
}

// Stale-serve cache (FIX-B 2026-12-03): GeckoTerminal rate-limits
// (429) under load; the last good candle payload per pool+interval is
// served with stale:true instead of blanking every sparkline and
// indicator. Entries are usable for 1h; the response carries the age
// so clients can label it.
const CANDLE_CACHE = new Map(); // `${net}:${pool}:${interval}:${limit}` -> { payload, at }
const CANDLE_STALE_MAX_MS = 60 * 60 * 1000;
function candleCacheGet(key) {
  const hit = CANDLE_CACHE.get(key);
  if (hit && Date.now() - hit.at < CANDLE_STALE_MAX_MS) return hit;
  return null;
}
function candleCacheSet(key, payload) {
  CANDLE_CACHE.set(key, { payload, at: Date.now() });
  if (CANDLE_CACHE.size > 2000) {
    const first = CANDLE_CACHE.keys().next().value;
    CANDLE_CACHE.delete(first);
  }
}

// In-memory pool resolution cache: pool addresses rarely change, and every
// chart request otherwise burns a GeckoTerminal call just to resolve the pool.
// 10-minute TTL slashes our GT call volume roughly in half.
const POOL_CACHE = new Map(); // `${net}:${mint}` -> { pool, at }
const POOL_TTL_MS = 10 * 60 * 1000;
function poolCacheGet(net, mint) {
  const hit = POOL_CACHE.get(`${net}:${mint}`);
  if (hit && Date.now() - hit.at < POOL_TTL_MS) return hit.pool;
  return null;
}
function poolCacheSet(net, mint, pool) {
  POOL_CACHE.set(`${net}:${mint}`, { pool, at: Date.now() });
  if (POOL_CACHE.size > 2000) {
    const first = POOL_CACHE.keys().next().value;
    POOL_CACHE.delete(first);
  }
}

export default async function handler(req, res) {
  const url = new URL(req.url, "http://x");
  const mint = url.searchParams.get("mint") || "";
  const chain = (url.searchParams.get("chain") || "solana").toLowerCase();
  const interval = url.searchParams.get("interval") || "1h";
  const limit = Math.min(Number(url.searchParams.get("limit")) || 200, 1000);
  let pool = url.searchParams.get("pool") || "";
  if (!mint && !pool) return send(res, 400, { ok: false, error: "mint required" });

  const net = NETWORK[chain] || (chain && chain !== "solana" ? chain : "solana");
  const tf = TF[interval] || TF["1h"];
  cache(res, 30, 120);

  try {
    // 1. Resolve the deepest pool for this token if not supplied (cached).
    let poolMeta = null;
    if (!pool) {
      pool = poolCacheGet(net, mint);
      if (!pool) {
        const pools = await gt(`/networks/${net}/tokens/${mint}/pools?page=1`);
        const arr = (pools?.data || []);
        if (!arr.length) return send(res, 200, { ok: true, candles: [], pool: null, note: "no pool found" });
        // pick the most-traded pool (deepest real price discovery): 24h volume, then liquidity.
        const score = (p) => Number(p.attributes?.volume_usd?.h24 || 0) * 1e6 + Number(p.attributes?.reserve_in_usd || 0);
        arr.sort((a, b) => score(b) - score(a));
        poolMeta = arr[0];
        pool = poolMeta.attributes?.address || poolMeta.id?.split("_").pop();
        poolCacheSet(net, mint, pool);
      }
    }

    // 2. Fetch OHLCV for that pool.
    const cacheKey = `${net}:${pool}:${interval}:${limit}`;
    let ohlc;
    try {
      ohlc = await gt(`/networks/${net}/pools/${pool}/ohlcv/${tf.timeframe}?aggregate=${tf.aggregate}&limit=${limit}&currency=usd`);
    } catch (e) {
      const stale = candleCacheGet(cacheKey);
      if (stale) {
        res.setHeader("Retry-After", String(e?.retryAfterSec || 60));
        return send(res, 200, {
          ...stale.payload,
          stale: true,
          staleAgeSec: Math.round((Date.now() - stale.at) / 1000),
          note: `geckoterminal ${e?.status || "error"} — serving last good candles`,
        });
      }
      throw e;
    }
    const list = ohlc?.data?.attributes?.ohlcv_list || [];
    // GeckoTerminal returns newest-first; lightweight-charts wants ascending unique times.
    const candles = list
      .map((c) => ({ time: c[0], open: c[1], high: c[2], low: c[3], close: c[4], volume: c[5] }))
      .filter((c) => Number.isFinite(c.time) && Number.isFinite(c.close))
      .sort((a, b) => a.time - b.time);

    const payload = {
      ok: true,
      pool,
      poolName: poolMeta?.attributes?.name || null,
      dex: poolMeta?.relationships?.dex?.data?.id || null,
      interval,
      candles,
    };
    if (candles.length) {
      candleCacheSet(cacheKey, payload);
      // Mint-keyed copy too: if pool resolution itself 429s next time,
      // the outer catch can still stale-serve without knowing the pool.
      if (mint) candleCacheSet(`${net}:mint:${mint}:${interval}:${limit}`, payload);
    }
    return send(res, 200, payload);
  } catch (e) {
    if (mint) {
      const stale = candleCacheGet(`${net}:mint:${mint}:${interval}:${limit}`);
      if (stale) {
        res.setHeader("Retry-After", String(e?.retryAfterSec || 60));
        return send(res, 200, {
          ...stale.payload,
          stale: true,
          staleAgeSec: Math.round((Date.now() - stale.at) / 1000),
          note: `geckoterminal ${e?.status || "error"} — serving last good candles`,
        });
      }
    }
    // No stale copy to serve: honest error + Retry-After so clients
    // back off instead of hammering a throttled upstream.
    const retryAfterSec = e?.retryAfterSec || (e?.status === 429 ? 60 : null);
    if (retryAfterSec) res.setHeader("Retry-After", String(retryAfterSec));
    return send(res, 200, { ok: false, error: String(e?.message || e), candles: [], ...(retryAfterSec ? { retryAfterSec } : {}) });
  }
}
