// SafeSwap i18n — a tiny, no-build localization framework.
//
// A plain ES module (no bundler, no dependencies). It gives the app:
//   1. t(key, vars?)        — catalog lookup with {var} interpolation; falls
//      back to the raw key when a string is missing (so the UI never shows
//      "undefined" and the missing key is obvious to translators).
//   2. setLocale / getLocale — switch the active catalog at runtime.
//   3. available()          — every registered locale code (always includes en).
//   4. formatAmount(n, token?) and formatCurrency(n) — locale-aware numbers via
//      Intl.NumberFormat, so 1234.5 renders "1,234.5" in en and "1.234,5" in de.
//
// CONTRIBUTING A LANGUAGE (this is the whole job — backs issues #16–#18):
//   1. Copy web/locales/en.json to web/locales/<code>.json (e.g. de.json).
//   2. Translate the string VALUES. Keep the keys and the {placeholders}.
//   3. Set the "$meta" block (code/name/nativeName/dir).
//   4. At runtime call:  await i18n.loadLocale("<code>")  then
//      i18n.setLocale("<code>").  No code changes, no rebuild.
//   (Or register a catalog object directly with i18n.registerLocale(code, cat)
//    — handy for tests and for bundling a few languages up front.)
//
// The English catalog is bundled inline below so the module works synchronously
// in Node (the test harness) and on first paint with no fetch. Every other
// locale is a JSON file loaded on demand.
//
// -------------------------------------------------------------------------
// Automated test:  node web/lib/i18n.test.mjs
// -------------------------------------------------------------------------

"use strict";

// The default locale ships with the module so t() always resolves and the
// page renders before any locale file is fetched. Keep this in sync with
// web/locales/en.json (the file is the source of truth contributors copy).
import enCatalog from "../locales/en.json" with { type: "json" };

export const DEFAULT_LOCALE = "en";

// Where on-demand locale files live, relative to this module.
const LOCALES_BASE = "../locales";

// Registered catalogs, keyed by locale code.  code -> { ...strings, $meta }
const catalogs = Object.create(null);

let activeLocale = DEFAULT_LOCALE;

// A short-lived cache of constructed Intl.NumberFormat instances. Building one
// per call is wasteful; the key folds in everything that changes the output.
const numberFormatCache = new Map();

// ---------------------------------------------------------------------------
// catalog registration
// ---------------------------------------------------------------------------

// Register (or replace) a locale's catalog. `catalog` is the parsed JSON object
// — a flat map of key -> string, plus an optional "$meta" block. Returns the
// code so callers can chain.
export function registerLocale(code, catalog) {
  if (!code || typeof code !== "string") {
    throw new TypeError("registerLocale: code must be a non-empty string");
  }
  if (!catalog || typeof catalog !== "object") {
    throw new TypeError("registerLocale: catalog must be an object");
  }
  catalogs[code] = catalog;
  return code;
}

// Fetch web/locales/<code>.json and register it. Resolves to the code on
// success. Used in the browser; the test harness uses registerLocale directly.
// `opts.fetchImpl` lets callers inject a fetch (handy for non-browser hosts).
export async function loadLocale(code, opts) {
  opts = opts || {};
  if (catalogs[code]) return code; // already registered — no refetch
  const base = opts.baseUrl || LOCALES_BASE;
  const url = base.replace(/\/$/, "") + "/" + code + ".json";
  const f = opts.fetchImpl || (typeof fetch !== "undefined" ? fetch : null);
  if (!f) {
    throw new Error("loadLocale: no fetch available; pass opts.fetchImpl");
  }
  const res = await f(url);
  if (!res || !res.ok) {
    throw new Error("loadLocale: failed to load " + url + " (" + (res && res.status) + ")");
  }
  const catalog = await res.json();
  registerLocale(code, catalog);
  return code;
}

// ---------------------------------------------------------------------------
// {var} interpolation
// ---------------------------------------------------------------------------

// Replace {name} placeholders in `template` with vars[name]. Unmatched
// placeholders are left intact (so a missing var is visible, not blanked).
// Doubling a brace — {{ or }} — escapes a literal { or }.
function interpolate(template, vars) {
  if (!vars) return template;
  return template.replace(/\{\{|\}\}|\{(\w+)\}/g, function (match, name) {
    if (match === "{{") return "{";
    if (match === "}}") return "}";
    return Object.prototype.hasOwnProperty.call(vars, name)
      ? String(vars[name])
      : match;
  });
}

// ---------------------------------------------------------------------------
// lookup
// ---------------------------------------------------------------------------

// Resolve a key against the active catalog, then the default catalog, then
// fall back to the key itself. Returns null if not found anywhere (so t() can
// decide the fallback).
function lookup(key) {
  const active = catalogs[activeLocale];
  if (active && typeof active[key] === "string") return active[key];
  const def = catalogs[DEFAULT_LOCALE];
  if (def && typeof def[key] === "string") return def[key];
  return null;
}

// Translate a key with optional {var} interpolation. Missing keys fall back to
// the key string itself — never throws, never returns undefined.
export function t(key, vars) {
  if (typeof key !== "string" || key.length === 0) return "";
  const template = lookup(key);
  if (template === null) {
    // Missing string: surface the key so it's obvious in the UI and to
    // translators, but still run interpolation in case the key is informative.
    return interpolate(key, vars);
  }
  return interpolate(template, vars);
}

// ---------------------------------------------------------------------------
// locale control
// ---------------------------------------------------------------------------

export function getLocale() {
  return activeLocale;
}

// Switch the active locale. The catalog must already be registered (call
// loadLocale/registerLocale first); unknown codes throw so a typo is loud
// rather than silently showing keys. Returns the new active locale.
export function setLocale(code) {
  if (!catalogs[code]) {
    throw new Error(
      "setLocale: locale \"" + code + "\" is not registered; " +
      "call loadLocale(\"" + code + "\") or registerLocale() first"
    );
  }
  activeLocale = code;
  numberFormatCache.clear();
  return activeLocale;
}

// Every registered locale code, default first, the rest sorted for stability.
export function available() {
  const codes = Object.keys(catalogs);
  const rest = codes.filter((c) => c !== DEFAULT_LOCALE).sort();
  return [DEFAULT_LOCALE].concat(rest);
}

// The "$meta" block for a locale (code/name/nativeName/dir), or null.
// Handy for building a language picker without parsing every catalog.
export function localeMeta(code) {
  const cat = catalogs[code || activeLocale];
  return (cat && cat.$meta) || null;
}

// ---------------------------------------------------------------------------
// number / currency formatting
// ---------------------------------------------------------------------------

// Tokens that should render with fiat-like precision (2 places) vs. crypto-like
// precision (more places, since a fraction of an ETH still matters).
const STABLE_TOKENS = { USDC: true, USDT: true, DAI: true };

function getNumberFormat(kind, n) {
  // The visible fraction-digit count depends on magnitude for crypto amounts,
  // so fold that into the cache key.
  const small = Math.abs(n) < 10;
  const cacheKey = activeLocale + "|" + kind + "|" + (small ? "s" : "l");
  let nf = numberFormatCache.get(cacheKey);
  if (nf) return nf;

  let options;
  if (kind === "currency") {
    options = { style: "currency", currency: "USD", maximumFractionDigits: 2 };
  } else if (kind === "stable") {
    options = { minimumFractionDigits: 2, maximumFractionDigits: 2 };
  } else {
    // generic crypto amount: more precision for small numbers
    options = { maximumFractionDigits: small ? 6 : 2 };
  }
  nf = new Intl.NumberFormat(activeLocale, options);
  numberFormatCache.set(cacheKey, nf);
  return nf;
}

// Format a token amount for the active locale. With a stablecoin token it pins
// 2 decimals; otherwise it shows up to 6 places for sub-10 values, 2 above.
// The token symbol is NOT appended (callers compose it via t() / a label).
export function formatAmount(n, token) {
  const num = Number(n);
  if (!Number.isFinite(num)) return "—";
  const kind = token && STABLE_TOKENS[String(token).toUpperCase()] ? "stable" : "amount";
  return getNumberFormat(kind, num).format(num);
}

// Format a USD currency value for the active locale (e.g. "$1,234.50",
// "1.234,50 $" in de).
export function formatCurrency(n) {
  const num = Number(n);
  if (!Number.isFinite(num)) return "—";
  return getNumberFormat("currency", num).format(num);
}

// ---------------------------------------------------------------------------
// register the bundled default locale, then export the handle
// ---------------------------------------------------------------------------

registerLocale(DEFAULT_LOCALE, enCatalog);

// The public handle matching the SafeSwap module contract. The named exports
// above are also available for tree-shaking / direct import in tests.
export const i18n = {
  t,
  setLocale,
  getLocale,
  available,
  formatAmount,
  formatCurrency,
  // extras beyond the minimal contract — for contributors and the UI:
  registerLocale,
  loadLocale,
  localeMeta,
  DEFAULT_LOCALE,
};

export default i18n;
