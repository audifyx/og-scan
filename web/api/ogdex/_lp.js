// OG DEX — LP burn computation (FIX-B 2026-12-03).
//
// Honest, on-chain LP burned share for a token's main pool:
//   lpBurnedPct = LP balance held by the Solana incinerator address
//                 / total LP mint supply * 100.
// LP sent to the incinerator is irretrievable, so that share can
// never be pulled. (LP destroyed via the burn instruction reduces
// supply and is not observable from current state alone — the method
// string says exactly what was measured.)
//
// The LP mint is read from the pool account itself. Layouts differ by
// DEX program; every parse is self-validating: one of the two token
// mints decoded from the account must equal the requested mint, and
// the decoded LP mint must parse as a real mint account on-chain.
// Position-based DEXes (Orca Whirlpool, Meteora DLMM, Raydium CLMM)
// have no LP token — they return lpBurnedPct:null with a note, never
// a fabricated number.
import { resilientRpc } from "./_lib.js";

const INCINERATOR = "1nc1nerator11111111111111111111111111111111";
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function base58Encode(bytes) {
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  const digits = [0];
  for (let i = zeros; i < bytes.length; i++) {
    let carry = bytes[i];
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j] << 8;
      digits[j] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) { digits.push(carry % 58); carry = (carry / 58) | 0; }
  }
  let out = "1".repeat(zeros);
  for (let i = digits.length - 1; i >= 0; i--) out += B58[digits[i]];
  return out;
}

function pubkeyAt(buf, offset) {
  if (!buf || buf.length < offset + 32) return null;
  return base58Encode(buf.subarray(offset, offset + 32));
}

// Pool-account layouts keyed by owner program. Each returns the two
// token mints + LP mint, or null when the account shape doesn't match.
const LAYOUTS = {
  // Raydium AMM v4 (752-byte AmmInfo): pubkeys coinVault@336 pcVault@368
  // coinMint@400 pcMint@432 lpMint@464 (verified live against the WIF pool)
  "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8": (buf) => ({
    mintA: pubkeyAt(buf, 400), mintB: pubkeyAt(buf, 432), lpMint: pubkeyAt(buf, 464),
  }),
  // Raydium CPMM: disc8 bump1 ammConfig@9 poolCreator@41 token0Vault@73
  // token1Vault@105 lpMint@137 token0Mint@169 token1Mint@201
  "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C": (buf) => ({
    mintA: pubkeyAt(buf, 169), mintB: pubkeyAt(buf, 201), lpMint: pubkeyAt(buf, 137),
  }),
  // PumpSwap: disc8 poolBump@8 index@9 creator@11 baseMint@43 quoteMint@75 lpMint@107
  "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA": (buf) => ({
    mintA: pubkeyAt(buf, 43), mintB: pubkeyAt(buf, 75), lpMint: pubkeyAt(buf, 107),
  }),
};

const POSITION_BASED = {
  "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc": "Orca Whirlpool",
  "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo": "Meteora DLMM",
  "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK": "Raydium CLMM",
};

const cache = new Map(); // mint -> { at, value }
const TTL_MS = 10 * 60 * 1000;

async function mainPool(mint) {
  try {
    const r = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${mint}`, {
      headers: { Accept: "application/json" },
    });
    if (!r.ok) return null;
    const d = await r.json();
    const pairs = (d?.pairs || []).filter((p) => p.chainId === "solana" && p.pairAddress);
    if (!pairs.length) return null;
    pairs.sort((a, b) => (Number(b.liquidity?.usd) || 0) - (Number(a.liquidity?.usd) || 0));
    const top = pairs[0];
    return { pool: top.pairAddress, dexId: top.dexId || null, liquidityUsd: Number(top.liquidity?.usd) || null };
  } catch {
    return null;
  }
}

async function isMintAccount(addr) {
  const info = await resilientRpc("getAccountInfo", [addr, { encoding: "jsonParsed" }]);
  const v = info?.value;
  if (!v) return false;
  if (v.owner !== TOKEN_PROGRAM && v.owner !== TOKEN_2022_PROGRAM) return false;
  return v.data?.parsed?.type === "mint";
}

/**
 * Compute LP burn stats for a mint's main pool.
 * Returns { lpMint, lpBurnedPct, lpLargestAccountPct, pool, dexId,
 * liquidityUsd, method, note } — percentages null when not computable.
 */
export async function computeLpBurn(mint) {
  const hit = cache.get(mint);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
  const value = await computeLpBurnUncached(mint).catch((e) => ({
    lpMint: null, lpBurnedPct: null, lpLargestAccountPct: null,
    pool: null, dexId: null, liquidityUsd: null,
    method: "incinerator-balance", note: `LP check failed: ${String(e?.message || e)}`,
  }));
  cache.set(mint, { at: Date.now(), value });
  if (cache.size > 1000) cache.delete(cache.keys().next().value);
  return value;
}

async function computeLpBurnUncached(mint) {
  const base = { lpMint: null, lpBurnedPct: null, lpLargestAccountPct: null, method: "incinerator-balance" };
  const mp = await mainPool(mint);
  if (!mp) return { ...base, pool: null, dexId: null, liquidityUsd: null, note: "No Solana DEX pool found for this token." };

  const info = await resilientRpc("getAccountInfo", [mp.pool, { encoding: "base64" }]);
  const v = info?.value;
  if (!v) return { ...base, ...mp, note: "Main pool account could not be read on-chain." };

  if (POSITION_BASED[v.owner]) {
    return { ...base, ...mp, note: `Main pool is ${POSITION_BASED[v.owner]} — liquidity is held as positions, not an LP token, so an LP burn share does not exist.` };
  }
  const parse = LAYOUTS[v.owner];
  if (!parse) return { ...base, ...mp, note: `Main pool program (${v.owner}) has no supported LP-mint layout.` };

  const buf = Buffer.from(v.data?.[0] || "", "base64");
  const decoded = parse(buf);
  if (!decoded?.lpMint || (decoded.mintA !== mint && decoded.mintB !== mint)) {
    return { ...base, ...mp, note: "Pool account layout did not validate against this mint." };
  }
  if (!(await isMintAccount(decoded.lpMint))) {
    return { ...base, ...mp, note: "Decoded LP mint is not a mint account on-chain." };
  }

  // Supply from the mint account itself (getTokenSupply is blocked on
  // some public RPC paths; getAccountInfo parsed is equivalent).
  const mintInfo = await resilientRpc("getAccountInfo", [decoded.lpMint, { encoding: "jsonParsed" }]);
  const parsed = mintInfo?.value?.data?.parsed?.info;
  const decimals = Number(parsed?.decimals);
  const supplyRaw = Number(parsed?.supply);
  const supply = Number.isFinite(supplyRaw) && Number.isFinite(decimals) ? supplyRaw / 10 ** decimals : NaN;
  if (!Number.isFinite(supply)) {
    return { ...base, ...mp, lpMint: decoded.lpMint, note: "LP mint supply could not be read on-chain." };
  }
  if (supply === 0) {
    // A live pool whose LP mint supply is 0: every LP token ever
    // minted was destroyed (burn instruction). No LP exists that
    // anyone could use to pull liquidity — effectively 100% burned.
    return {
      lpMint: decoded.lpMint,
      lpBurnedPct: 100,
      lpLargestAccountPct: 0,
      pool: mp.pool,
      dexId: mp.dexId,
      liquidityUsd: mp.liquidityUsd,
      method: "supply-zero",
      note: "LP mint supply is 0 — every LP token was burned, so no LP exists that could pull this liquidity.",
    };
  }

  // Burned = incinerator's LP balance. Read via ATA derivation +
  // getMultipleAccounts (getAccountInfo-class reads work on every RPC
  // path; indexed getTokenAccountsByOwner/getTokenLargestAccounts fail
  // from this server — verified live 2026-12-03 on WIF). A missing ATA
  // is a genuine 0; a failed read stays null, never a fabricated 0%.
  let burned = null;
  try {
    const [{ PublicKey }, { getAssociatedTokenAddressSync }] = await Promise.all([
      import("@solana/web3.js"),
      import("@solana/spl-token"),
    ]);
    const owner = new PublicKey(INCINERATOR);
    const lpMintPk = new PublicKey(decoded.lpMint);
    const atas = [TOKEN_PROGRAM, TOKEN_2022_PROGRAM].map((prog) =>
      getAssociatedTokenAddressSync(lpMintPk, owner, true, new PublicKey(prog)).toBase58(),
    );
    const multi = await resilientRpc("getMultipleAccounts", [atas, { encoding: "jsonParsed" }]);
    if (multi && Array.isArray(multi.value)) {
      burned = 0;
      for (const a of multi.value) {
        burned += Number(a?.data?.parsed?.info?.tokenAmount?.uiAmount) || 0;
      }
    }
  } catch {
    burned = null;
  }
  // Largest holder share is secondary: one retry, then honest null.
  let largest = null;
  for (let attempt = 0; attempt < 2 && largest === null; attempt++) {
    const largestRes = await resilientRpc("getTokenLargestAccounts", [decoded.lpMint]);
    if (largestRes && Array.isArray(largestRes.value) && largestRes.value.length) {
      largest = 0;
      for (const a of largestRes.value) {
        const amt = Number(a.uiAmount) || 0;
        if (amt > largest) largest = amt;
      }
    }
  }
  const pct = (n) => (n === null ? null : Math.round((n / supply) * 10000) / 100);
  return {
    lpMint: decoded.lpMint,
    lpBurnedPct: pct(burned),
    lpLargestAccountPct: pct(largest),
    pool: mp.pool,
    dexId: mp.dexId,
    liquidityUsd: mp.liquidityUsd,
    method: "incinerator-balance",
    note: burned === null
      ? "LP burn could not be read on-chain right now — retry shortly. Nothing is estimated."
      : "Burned share = LP held by the Solana incinerator address / total LP supply. Time-locked LP is not measured.",
  };
}
