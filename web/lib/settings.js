// SafeSwap — settings store (Part: SETTINGS).
//
// Plain ES module, no bundler, no external deps. Persists to localStorage and
// supports subscribe()/set() reactivity for the swap UI.
//
// Contract:
//   export const settings = {
//     get():{slippageBps, preferredChains:string[], theme:"dark"|"light", locale:string},
//     set(partial),
//     reset(),
//     subscribe(fn):()=>void
//   }
//
// Notes
// - slippageBps is clamped to 1..5000 (0.01%..50%) and coerced to an integer.
// - preferredChains must be a non-empty array of non-empty strings, else the
//   default is kept (bad/empty input is rejected, not persisted as garbage).
// - theme must be "dark" | "light", locale a non-empty string.
// - subscribe(fn) fires on EVERY set() (and reset()) with the current settings
//   snapshot, and returns an unsubscribe function.

const STORAGE_KEY = "safeswap.settings.v1";

const SLIPPAGE_MIN = 1;
const SLIPPAGE_MAX = 5000;

const DEFAULTS = Object.freeze({
  slippageBps: 50,
  preferredChains: Object.freeze(["Ethereum", "Base"]),
  theme: "dark",
  locale: "en",
});

// Resolve a localStorage-like object. In the browser this is window.localStorage;
// in node tests a fake is injected via settings._setStorage(fake).
function defaultStorage() {
  try {
    if (typeof localStorage !== "undefined") return localStorage;
  } catch (_) {
    /* access can throw in some sandboxed contexts */
  }
  if (typeof globalThis !== "undefined" && globalThis.localStorage) {
    return globalThis.localStorage;
  }
  return null;
}

let storage = defaultStorage();

function freshDefaults() {
  return {
    slippageBps: DEFAULTS.slippageBps,
    preferredChains: DEFAULTS.preferredChains.slice(),
    theme: DEFAULTS.theme,
    locale: DEFAULTS.locale,
  };
}

function clampSlippage(v) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return DEFAULTS.slippageBps;
  if (n < SLIPPAGE_MIN) return SLIPPAGE_MIN;
  if (n > SLIPPAGE_MAX) return SLIPPAGE_MAX;
  return n;
}

function sanitizeChains(v, fallback) {
  if (!Array.isArray(v)) return fallback;
  const cleaned = v
    .filter((c) => typeof c === "string")
    .map((c) => c.trim())
    .filter((c) => c.length > 0);
  return cleaned.length > 0 ? cleaned : fallback;
}

function sanitizeTheme(v, fallback) {
  return v === "dark" || v === "light" ? v : fallback;
}

function sanitizeLocale(v, fallback) {
  if (typeof v !== "string") return fallback;
  const s = v.trim();
  return s.length > 0 ? s : fallback;
}

// Produce a clean, fully-populated state from an arbitrary (possibly bad)
// object, falling back to `base` for any field that is absent or invalid.
function normalize(input, base) {
  const src = input && typeof input === "object" ? input : {};
  const b = base || freshDefaults();
  return {
    slippageBps:
      "slippageBps" in src ? clampSlippage(src.slippageBps) : clampSlippage(b.slippageBps),
    preferredChains:
      "preferredChains" in src
        ? sanitizeChains(src.preferredChains, b.preferredChains.slice())
        : b.preferredChains.slice(),
    theme: "theme" in src ? sanitizeTheme(src.theme, b.theme) : b.theme,
    locale: "locale" in src ? sanitizeLocale(src.locale, b.locale) : b.locale,
  };
}

function load() {
  if (!storage) return freshDefaults();
  let raw;
  try {
    raw = storage.getItem(STORAGE_KEY);
  } catch (_) {
    return freshDefaults();
  }
  if (!raw) return freshDefaults();
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (_) {
    return freshDefaults();
  }
  // Merge persisted values over defaults so a partially-written or
  // forward/backward-incompatible blob still yields a complete, valid state.
  return normalize(parsed, freshDefaults());
}

function persist(state) {
  if (!storage) return;
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch (_) {
    /* quota / private-mode failures are non-fatal */
  }
}

let state = load();
const subscribers = new Set();

function snapshot() {
  return {
    slippageBps: state.slippageBps,
    preferredChains: state.preferredChains.slice(),
    theme: state.theme,
    locale: state.locale,
  };
}

function emit() {
  const snap = snapshot();
  for (const fn of Array.from(subscribers)) {
    try {
      fn(snap);
    } catch (_) {
      /* a throwing subscriber must not break the others */
    }
  }
}

export const settings = {
  get() {
    return snapshot();
  },

  set(partial) {
    state = normalize(partial, state);
    persist(state);
    emit();
    return snapshot();
  },

  reset() {
    state = freshDefaults();
    persist(state);
    emit();
    return snapshot();
  },

  subscribe(fn) {
    if (typeof fn !== "function") return () => {};
    subscribers.add(fn);
    return () => {
      subscribers.delete(fn);
    };
  },

  // --- test/seam hooks (not part of the public contract) ------------------
  // Inject a fake localStorage and reload state from it. Used by the node test.
  _setStorage(fake) {
    storage = fake || null;
    state = load();
  },
};

export default settings;
