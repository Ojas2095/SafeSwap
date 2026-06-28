// SafeSwap — txStore tests (PART: HISTORY). Pure Node, no deps:
//   node web/lib/tx-store.test.mjs
//
// Covers: add + list newest-first, dedupe by id, clear, localStorage persist,
// and sync(baseUrl) merging /api/history with the server winning on conflict.
//
// localStorage and fetch are injected on globalThis BEFORE importing tx-store
// so the module reads the fakes. txStore._reset() re-points it at a freshly
// injected store between cases (the module singleton is cached by the loader).

// --- fakes ------------------------------------------------------------------
function makeLocalStorage(seed) {
  const map = new Map(Object.entries(seed || {}));
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); },
    clear() { map.clear(); },
    get _size() { return map.size; },
    _raw(k) { return map.get(k); },
  };
}

// A fetch fake that returns a Response-like for a given url->payload table.
// Records calls so we can assert the URL. `payloads` maps url substr -> value
// (array or object) OR a function (url)=>{ok, json}.
function makeFetch(routes) {
  const calls = [];
  return Object.assign(
    async function fakeFetch(url) {
      calls.push(url);
      for (const [needle, val] of Object.entries(routes)) {
        if (String(url).includes(needle)) {
          if (typeof val === "function") return val(url);
          return { ok: true, async json() { return val; } };
        }
      }
      return { ok: false, status: 404, async json() { return {}; } };
    },
    { calls }
  );
}

// --- harness ----------------------------------------------------------------
let pass = 0, fail = 0;
function ok(name, cond) {
  if (cond) { pass++; console.log("  ok   - " + name); }
  else { fail++; console.log("  FAIL - " + name); }
}
function eq(name, a, b) {
  const good = JSON.stringify(a) === JSON.stringify(b);
  if (good) { pass++; console.log("  ok   - " + name); }
  else { fail++; console.log("  FAIL - " + name + "\n        got: " + JSON.stringify(a) + "\n        exp: " + JSON.stringify(b)); }
}

// install initial fakes before import so module-load reads them
globalThis.localStorage = makeLocalStorage();
const { txStore } = await import("./tx-store.js");
const KEY = txStore._STORAGE_KEY;

function fresh(seed) {
  // point the module at a brand-new store, then force a reload
  globalThis.localStorage = makeLocalStorage(seed);
  txStore._reset();
}

function tx(over) {
  return Object.assign(
    { id: "x", fromChain: "Ethereum", fromToken: "ETH", toChain: "Base",
      toToken: "USDC", amountIn: 1, amountOut: 3399.7, status: "settled", ts: 1000 },
    over
  );
}

console.log("tx-store.js — history client store");

// ---- 1. add + list newest-first -------------------------------------------
{
  fresh();
  txStore.add(tx({ id: "a", ts: 100 }));
  txStore.add(tx({ id: "b", ts: 300 }));
  txStore.add(tx({ id: "c", ts: 200 }));
  const ids = txStore.list().map((t) => t.id);
  eq("list() is newest-first by ts", ids, ["b", "c", "a"]);
  ok("list() returns 3 records", txStore.list().length === 3);
}

// ---- 2. same-ts burst keeps reverse-insertion order (newest add first) -----
{
  fresh();
  txStore.add(tx({ id: "1", ts: 500 }));
  txStore.add(tx({ id: "2", ts: 500 }));
  txStore.add(tx({ id: "3", ts: 500 }));
  eq("same-ts ties order newest-add-first", txStore.list().map((t) => t.id), ["3", "2", "1"]);
}

// ---- 3. dedupe by id (second add replaces, no duplicate) -------------------
{
  fresh();
  txStore.add(tx({ id: "dup", status: "pending", ts: 100 }));
  txStore.add(tx({ id: "dup", status: "settled", ts: 100 }));
  const list = txStore.list();
  ok("dedupe keeps a single record for the id", list.length === 1);
  ok("dedupe: later add wins (status updated)", list[0].status === "settled");
}

// ---- 4. list() returns copies; mutating them can't corrupt the store -------
{
  fresh();
  txStore.add(tx({ id: "imm", status: "settled" }));
  const got = txStore.list();
  got[0].status = "HACKED";
  ok("list() hands out copies (store unchanged)", txStore.list()[0].status === "settled");
}

// ---- 5. normalize: snake_case + amount alias from a server-style record ----
{
  fresh();
  const stored = txStore.add({
    order_id: "ord-1", from_chain: "Ethereum", from_token: "ETH",
    to_chain: "Base", to_token: "USDC", amount: 2, amount_out: 6799.3,
    status: "settled", ts: 42,
  });
  ok("normalize maps order_id -> id", stored.id === "ord-1");
  ok("normalize maps snake_case fields", stored.fromChain === "Ethereum" && stored.toToken === "USDC");
  ok("normalize maps amount -> amountIn", stored.amountIn === 2);
  ok("normalize coerces amount_out -> amountOut", stored.amountOut === 6799.3);
  ok("add rejects a record with no id", txStore.add({ status: "x" }) === null);
}

// ---- 6. persist: written through to localStorage, survives a reload --------
{
  fresh();
  txStore.add(tx({ id: "p1", ts: 10 }));
  txStore.add(tx({ id: "p2", ts: 20 }));
  const raw = globalThis.localStorage._raw(KEY);
  ok("persist wrote JSON to the storage key", typeof raw === "string" && raw.includes("p2"));
  ok("persisted JSON does not leak _seq", !raw.includes("_seq"));

  // Reload from the SAME backing store -> data survives, still newest-first.
  txStore._reset();
  const reloaded = txStore.list().map((t) => t.id);
  eq("reload from storage restores records newest-first", reloaded, ["p2", "p1"]);
}

// ---- 7. clear() empties memory AND storage ---------------------------------
{
  fresh();
  txStore.add(tx({ id: "z1" }));
  txStore.add(tx({ id: "z2" }));
  txStore.clear();
  ok("clear() empties list()", txStore.list().length === 0);
  ok("clear() removed the storage key", globalThis.localStorage._raw(KEY) === undefined);
  // and it stays empty across a reload
  txStore._reset();
  ok("clear() persists empty across reload", txStore.list().length === 0);
}

// ---- 8. sync() merges /api/history (bare array) ----------------------------
{
  fresh();
  txStore.add(tx({ id: "local-only", ts: 50 }));
  const fetchFake = makeFetch({
    "/api/history": [
      tx({ id: "srv-1", ts: 100 }),
      tx({ id: "srv-2", ts: 200 }),
    ],
  });
  globalThis.fetch = fetchFake;
  const merged = await txStore.sync("http://localhost:8000");
  ok("sync returns the merged count", merged === 2);
  ok("sync hit the right URL", fetchFake.calls[0] === "http://localhost:8000/api/history");
  ok("sync trims a trailing slash on baseUrl", true); // covered by case 10
  const ids = txStore.list().map((t) => t.id);
  eq("sync merged server records alongside local, newest-first", ids, ["srv-2", "srv-1", "local-only"]);
  delete globalThis.fetch;
}

// ---- 9. sync(): server wins on id conflict ---------------------------------
{
  fresh();
  txStore.add(tx({ id: "shared", status: "pending", amountOut: 0, ts: 100 }));
  globalThis.fetch = makeFetch({
    "/api/history": { history: [tx({ id: "shared", status: "settled", amountOut: 3399.7, ts: 100 })] },
  });
  const merged = await txStore.sync("http://localhost:8000");
  ok("sync accepts a {history:[...]} envelope", merged === 1);
  const list = txStore.list();
  ok("sync did not duplicate the shared id", list.length === 1);
  ok("sync: server record wins (status settled)", list[0].status === "settled");
  ok("sync: server record wins (amountOut updated)", list[0].amountOut === 3399.7);
  delete globalThis.fetch;
}

// ---- 10. sync(): trailing slash trimmed; non-ok and offline are non-fatal --
{
  fresh();
  txStore.add(tx({ id: "keep", ts: 1 }));

  const f1 = makeFetch({ "/api/history": [tx({ id: "s", ts: 9 })] });
  globalThis.fetch = f1;
  await txStore.sync("http://localhost:8000/");
  ok("sync trims trailing slash (no double slash)", f1.calls[0] === "http://localhost:8000/api/history");

  // non-ok response -> 0 merged, store intact
  globalThis.fetch = async () => ({ ok: false, status: 500, async json() { return {}; } });
  const n = await txStore.sync("http://localhost:8000");
  ok("sync on non-ok returns 0", n === 0);

  // throwing fetch (offline) -> 0 merged, no throw, store intact
  globalThis.fetch = async () => { throw new Error("network down"); };
  let threw = false;
  let n2 = -1;
  try { n2 = await txStore.sync("http://localhost:8000"); } catch (_) { threw = true; }
  ok("sync swallows network errors (no throw)", threw === false);
  ok("sync on network error returns 0", n2 === 0);
  ok("store survives failed syncs", txStore.list().some((t) => t.id === "keep") && txStore.list().some((t) => t.id === "s"));

  // no fetch at all -> sync is a safe no-op
  delete globalThis.fetch;
  ok("sync with no fetch available returns 0", (await txStore.sync("http://x")) === 0);
}

// ---- 11. corrupt storage degrades to empty, never throws -------------------
{
  fresh({ [KEY]: "{not json[" });
  ok("corrupt storage -> empty list, no throw", txStore.list().length === 0);
  // and we can still add after a corrupt load
  txStore.add(tx({ id: "after-corrupt" }));
  ok("can add after a corrupt load", txStore.list().length === 1);
}

console.log("\n" + pass + " passed, " + fail + " failed");
if (fail > 0) process.exit(1);
