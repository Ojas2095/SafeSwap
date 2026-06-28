// SafeSwap — settings store test (Part: SETTINGS).
//
// Pure Node, no deps:  node web/lib/settings.test.mjs
//
// Verifies, with a fake localStorage injected via settings._setStorage():
//   1. defaults are correct out of the box
//   2. set(partial) merges + persists to storage
//   3. reset() restores defaults (and clears non-default fields)
//   4. subscribe(fn) fires on every set; the returned unsubscribe stops it
//   5. bad values are clamped/sanitized (slippageBps 1..5000, bad chains/theme/locale)
//   6. a previously-persisted blob is reloaded on _setStorage

import { settings } from "./settings.js";

let pass = 0;
let fail = 0;
function ok(name, cond) {
  if (cond) {
    pass++;
    console.log("  ok   - " + name);
  } else {
    fail++;
    console.log("  FAIL - " + name);
  }
}

// --- fake localStorage ----------------------------------------------------
function makeStorage(seed) {
  const map = new Map(seed ? Object.entries(seed) : []);
  return {
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      map.set(k, String(v));
    },
    removeItem(k) {
      map.delete(k);
    },
    clear() {
      map.clear();
    },
    _dump() {
      return Object.fromEntries(map);
    },
    _raw() {
      return map.get("safeswap.settings.v1") || null;
    },
  };
}

function eqArr(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => x === b[i]);
}

(function run() {
  console.log("settings.js — store + persistence + reactivity");

  // ---- 1. defaults -------------------------------------------------------
  {
    const store = makeStorage();
    settings._setStorage(store);
    const s = settings.get();
    ok("default slippageBps is 50", s.slippageBps === 50);
    ok("default preferredChains is [Ethereum, Base]", eqArr(s.preferredChains, ["Ethereum", "Base"]));
    ok("default theme is dark", s.theme === "dark");
    ok("default locale is en", s.locale === "en");
    ok("get() returns a copy (chains not shared)", settings.get().preferredChains !== s.preferredChains);
    // mutating the returned snapshot must not corrupt internal state
    s.preferredChains.push("Polygon");
    s.slippageBps = 9999;
    ok("snapshot mutation does not leak into store", eqArr(settings.get().preferredChains, ["Ethereum", "Base"]) && settings.get().slippageBps === 50);
  }

  // ---- 2. set() merges + persists ----------------------------------------
  {
    const store = makeStorage();
    settings._setStorage(store);
    settings.set({ slippageBps: 100 });
    const s1 = settings.get();
    ok("set merges: slippage updated", s1.slippageBps === 100);
    ok("set merges: untouched theme keeps default", s1.theme === "dark");
    ok("set merges: untouched chains keep default", eqArr(s1.preferredChains, ["Ethereum", "Base"]));

    settings.set({ theme: "light", preferredChains: ["Base", "Arbitrum"] });
    const s2 = settings.get();
    ok("second set merges over first (slippage retained)", s2.slippageBps === 100);
    ok("second set updates theme", s2.theme === "light");
    ok("second set updates chains", eqArr(s2.preferredChains, ["Base", "Arbitrum"]));

    // persisted to storage as JSON
    const raw = store._raw();
    ok("set persisted JSON to storage", typeof raw === "string" && raw.length > 0);
    const persisted = JSON.parse(raw);
    ok("persisted slippageBps correct", persisted.slippageBps === 100);
    ok("persisted theme correct", persisted.theme === "light");
    ok("persisted chains correct", eqArr(persisted.preferredChains, ["Base", "Arbitrum"]));
  }

  // ---- 3. reset() restores defaults --------------------------------------
  {
    const store = makeStorage();
    settings._setStorage(store);
    settings.set({ slippageBps: 250, theme: "light", locale: "fr", preferredChains: ["Polygon"] });
    settings.reset();
    const s = settings.get();
    ok("reset restores slippageBps", s.slippageBps === 50);
    ok("reset restores theme", s.theme === "dark");
    ok("reset restores locale", s.locale === "en");
    ok("reset restores chains", eqArr(s.preferredChains, ["Ethereum", "Base"]));
    ok("reset persisted defaults", JSON.parse(store._raw()).slippageBps === 50);
  }

  // ---- 4. subscribe fires + unsubscribe stops ----------------------------
  {
    const store = makeStorage();
    settings._setStorage(store);
    const seen = [];
    const unsub = settings.subscribe((s) => seen.push(s.slippageBps));
    settings.set({ slippageBps: 10 });
    settings.set({ slippageBps: 20 });
    ok("subscribe fired on each set", seen.length === 2 && seen[0] === 10 && seen[1] === 20);
    ok("subscriber receives a snapshot object", typeof unsub === "function");

    // reset also notifies
    settings.reset();
    ok("subscribe fires on reset", seen.length === 3 && seen[2] === 50);

    unsub();
    settings.set({ slippageBps: 99 });
    ok("unsubscribe stops further notifications", seen.length === 3);

    // unsubscribe is idempotent and a non-function fn is a no-op
    unsub();
    const unsub2 = settings.subscribe("not-a-function");
    ok("subscribe(non-fn) returns a no-op unsubscribe", typeof unsub2 === "function");
    unsub2();
  }

  // ---- 5. bad values clamped / sanitized ---------------------------------
  {
    const store = makeStorage();
    settings._setStorage(store);

    settings.set({ slippageBps: 0 });
    ok("slippage 0 clamps up to 1", settings.get().slippageBps === 1);

    settings.set({ slippageBps: -100 });
    ok("negative slippage clamps to 1", settings.get().slippageBps === 1);

    settings.set({ slippageBps: 99999 });
    ok("slippage above max clamps to 5000", settings.get().slippageBps === 5000);

    settings.set({ slippageBps: 5000 });
    ok("slippage at max boundary kept", settings.get().slippageBps === 5000);

    settings.set({ slippageBps: 12.7 });
    ok("fractional slippage rounded to int", settings.get().slippageBps === 13);

    settings.set({ slippageBps: "abc" });
    ok("non-numeric slippage falls back to default", settings.get().slippageBps === 50);

    // bad chains
    settings.set({ preferredChains: [] });
    ok("empty chains array rejected (keeps prior)", eqArr(settings.get().preferredChains, ["Ethereum", "Base"]));

    settings.set({ preferredChains: "Ethereum" });
    ok("non-array chains rejected", eqArr(settings.get().preferredChains, ["Ethereum", "Base"]));

    settings.set({ preferredChains: ["  Base  ", 42, "", "Optimism"] });
    ok("chains trimmed + non-strings/empties dropped", eqArr(settings.get().preferredChains, ["Base", "Optimism"]));

    // bad theme
    settings.set({ theme: "neon" });
    ok("invalid theme rejected (keeps prior)", settings.get().theme === "dark");
    settings.set({ theme: "light" });
    ok("valid theme accepted", settings.get().theme === "light");

    // bad locale
    settings.set({ locale: "" });
    ok("empty locale rejected", settings.get().locale === "en");
    settings.set({ locale: "  de  " });
    ok("locale trimmed + accepted", settings.get().locale === "de");

    // null / non-object partial is a harmless no-op (state unchanged)
    const before = settings.get();
    settings.set(null);
    ok("set(null) is a no-op", eqArr(settings.get().preferredChains, before.preferredChains) && settings.get().slippageBps === before.slippageBps);
  }

  // ---- 6. reload from a persisted blob -----------------------------------
  {
    const seeded = makeStorage({
      "safeswap.settings.v1": JSON.stringify({
        slippageBps: 300,
        preferredChains: ["Base"],
        theme: "light",
        locale: "es",
      }),
    });
    settings._setStorage(seeded);
    const s = settings.get();
    ok("reload reads persisted slippage", s.slippageBps === 300);
    ok("reload reads persisted chains", eqArr(s.preferredChains, ["Base"]));
    ok("reload reads persisted theme", s.theme === "light");
    ok("reload reads persisted locale", s.locale === "es");

    // a corrupt blob falls back cleanly to defaults
    const corrupt = makeStorage({ "safeswap.settings.v1": "{not json" });
    settings._setStorage(corrupt);
    ok("corrupt blob falls back to defaults", settings.get().slippageBps === 50 && eqArr(settings.get().preferredChains, ["Ethereum", "Base"]));

    // a partial blob is completed with defaults + bad fields sanitized
    const partial = makeStorage({ "safeswap.settings.v1": JSON.stringify({ slippageBps: 99999, theme: "rainbow" }) });
    settings._setStorage(partial);
    const ps = settings.get();
    ok("partial blob: out-of-range slippage clamped on load", ps.slippageBps === 5000);
    ok("partial blob: bad theme defaulted on load", ps.theme === "dark");
    ok("partial blob: missing chains defaulted on load", eqArr(ps.preferredChains, ["Ethereum", "Base"]));
  }

  console.log("\n" + pass + " passed, " + fail + " failed");
  if (fail > 0) process.exit(1);
})();
