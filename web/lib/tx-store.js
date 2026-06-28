// SafeSwap — txStore: the client-side swap history (PART: HISTORY).
//
// In-memory + localStorage-persisted list of swaps the user has made, newest
// first. add(tx) dedupes by id; sync(baseUrl) GETs the server's /api/history
// and merges its records in (server is the source of truth on conflict).
//
// A tx is: { id, fromChain, fromToken, toChain, toToken, amountIn, amountOut,
//            status, ts }.  Only `id` is required for dedupe; the rest are
//            normalized best-effort so partial records (e.g. from a server
//            that names fields differently) still slot in cleanly.
//
// Pure ES module, no deps. localStorage and fetch are read off globalThis so
// the node test can inject fakes before importing.

const STORAGE_KEY = "safeswap.history.v1";

// Read the ambient localStorage / fetch each call so an injected fake (set on
// globalThis before any txStore method runs) is honored, and a missing one
// (non-browser, no fake) degrades to in-memory only.
function storage() {
  try {
    return globalThis.localStorage || null;
  } catch (_) {
    return null; // some sandboxes throw on access
  }
}
function fetchFn() {
  return (typeof globalThis.fetch === "function") ? globalThis.fetch : null;
}

// in-memory mirror, newest-first. Loaded lazily from storage on first touch.
let _mem = null;
let _loaded = false;
// Monotonic insertion counter. Used only as a tiebreaker so two records with
// the same `ts` still order most-recently-touched first (and a burst of adds
// within one millisecond stays in reverse-insertion order). Not persisted —
// it's a within-session ordering aid; ts is the durable sort key.
let _seq = 0;

function _now() {
  return Date.now();
}

// Coerce an arbitrary record into a normalized tx. Accepts both the camelCase
// client shape and a few snake_case server aliases so /api/history merges.
function normalize(raw) {
  if (!raw || typeof raw !== "object") return null;
  const pick = (...keys) => {
    for (const k of keys) {
      if (raw[k] !== undefined && raw[k] !== null && raw[k] !== "") return raw[k];
    }
    return undefined;
  };
  const id = pick("id", "order_id", "orderId", "tx_id", "txId");
  if (id === undefined) return null; // no id -> can't dedupe -> reject
  const tsRaw = pick("ts", "timestamp");
  const ts = tsRaw !== undefined ? Number(tsRaw) : _now();
  return {
    id: String(id),
    fromChain: pick("fromChain", "from_chain") ?? "",
    fromToken: pick("fromToken", "from_token") ?? "",
    toChain: pick("toChain", "to_chain") ?? "",
    toToken: pick("toToken", "to_token") ?? "",
    amountIn: Number(pick("amountIn", "amount_in", "amount") ?? 0),
    amountOut: Number(pick("amountOut", "amount_out") ?? 0),
    status: String(pick("status") ?? "pending"),
    ts: Number.isFinite(ts) ? ts : _now(),
  };
}

function _load() {
  if (_loaded) return _mem;
  _mem = [];
  const s = storage();
  if (s) {
    try {
      const rows = JSON.parse(s.getItem(STORAGE_KEY) || "[]");
      if (Array.isArray(rows)) {
        for (const r of rows) {
          const tx = normalize(r);
          if (tx) { tx._seq = ++_seq; _mem.push(tx); }
        }
      }
    } catch (_) {
      _mem = []; // corrupt store -> start clean rather than throw
    }
  }
  _sortNewestFirst(_mem);
  _loaded = true;
  return _mem;
}

function _sortNewestFirst(arr) {
  // Newest first by ts; ties broken by insertion order (later insert first).
  arr.sort((a, b) => (b.ts - a.ts) || ((b._seq || 0) - (a._seq || 0)));
  return arr;
}

function _persist() {
  const s = storage();
  if (!s) return;
  try {
    // Persist the public shape only — _seq is a within-session ordering aid.
    s.setItem(STORAGE_KEY, JSON.stringify(_mem.map(({ _seq, ...tx }) => tx))); // eslint-disable-line no-unused-vars
  } catch (_) {
    /* quota / unavailable — in-memory still authoritative this session */
  }
}

// Insert-or-replace by id, then re-sort. Server/newer record wins on conflict.
// Every touch bumps the insertion sequence so the most-recently-written record
// sorts first among same-ts ties.
function _upsert(tx) {
  tx._seq = ++_seq;
  const i = _mem.findIndex((x) => x.id === tx.id);
  if (i === -1) {
    _mem.push(tx);
  } else {
    _mem[i] = tx; // replace — last writer (caller) wins
  }
}

export const txStore = {
  // Add (or update) a swap. Dedupes by id: a second add with the same id
  // replaces the existing record rather than creating a duplicate. Returns the
  // normalized tx that was stored (or null if the record had no usable id).
  add(tx) {
    _load();
    const norm = normalize(tx);
    if (!norm) return null;
    _upsert(norm);
    _sortNewestFirst(_mem);
    _persist();
    return norm;
  },

  // All recorded swaps, newest first. Returns a fresh array (callers can't
  // mutate the internal store through it).
  list() {
    _load();
    // Drop the internal _seq tiebreaker from the public shape.
    return _mem.map(({ _seq, ...tx }) => tx); // eslint-disable-line no-unused-vars
  },

  // Forget everything, in memory and in storage.
  clear() {
    _mem = [];
    _loaded = true;
    const s = storage();
    if (s) {
      try {
        s.removeItem(STORAGE_KEY);
      } catch (_) {
        /* ignore */
      }
    }
  },

  // Pull server history from `${baseUrl}/api/history` and merge it in. The
  // server is treated as the source of truth: any record it returns replaces a
  // local one with the same id. Returns the count of records merged. Network /
  // parse failures are swallowed (offline-friendly) and return 0.
  async sync(baseUrl) {
    _load();
    const f = fetchFn();
    if (!f) return 0;
    const base = (baseUrl || "").replace(/\/+$/, "");
    let merged = 0;
    try {
      const res = await f(base + "/api/history");
      if (!res || !res.ok) return 0;
      const payload = await res.json();
      // Accept either a bare array or { history: [...] } / { swaps: [...] }.
      const rows = Array.isArray(payload)
        ? payload
        : (payload && (payload.history || payload.swaps || payload.txs)) || [];
      if (!Array.isArray(rows)) return 0;
      for (const r of rows) {
        const tx = normalize(r);
        if (!tx) continue;
        _upsert(tx);
        merged++;
      }
      _sortNewestFirst(_mem);
      _persist();
    } catch (_) {
      return merged; // partial merge survives; failure is non-fatal
    }
    return merged;
  },

  // Exposed for tests / advanced callers: the storage key + normalizer.
  _STORAGE_KEY: STORAGE_KEY,
  _normalize: normalize,

  // Test hook: drop the in-memory mirror AND the load flag, so the next call
  // re-reads whatever localStorage is currently injected on globalThis. Unlike
  // clear(), this does NOT touch storage — it's for swapping the backing fake
  // between test cases. No-op for production code that never calls it.
  _reset() {
    _mem = null;
    _loaded = false;
    _seq = 0;
  },
};
