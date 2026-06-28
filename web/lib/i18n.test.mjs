// SafeSwap — i18n framework test (backs issues #16–#18).
//
// Pure Node, no deps:  node web/lib/i18n.test.mjs
//
// Verifies, with no DOM and no network:
//   1. t() looks up a key in the bundled `en` catalog.
//   2. t() interpolates {var} placeholders, leaves unknown vars intact, and
//      escapes {{ to a literal brace.
//   3. t() falls back to the raw key when the string is missing.
//   4. registerLocale + setLocale switch the active catalog (and t() follows).
//   5. setLocale on an unknown code throws (a typo is loud, not silent).
//   6. available() lists `en` first plus any registered locale.
//   7. formatAmount / formatCurrency produce locale-specific strings
//      (en uses "." decimal + "," grouping; de flips them) and respect the
//      stablecoin precision rule.
//
// The test injects a small fake `de` catalog via registerLocale so it never
// touches the filesystem or network — exactly how a contributor's dropped-in
// web/locales/<code>.json would behave once loaded.

import {
  i18n,
  t,
  setLocale,
  getLocale,
  available,
  registerLocale,
  formatAmount,
  formatCurrency,
} from "./i18n.js";

let pass = 0;
let fail = 0;
function ok(name, cond) {
  if (cond) { pass++; console.log("  ok   - " + name); }
  else { fail++; console.log("  FAIL - " + name); }
}
function eq(name, got, want) {
  ok(name + " (got " + JSON.stringify(got) + ")", got === want);
}
function throws(name, fn) {
  try { fn(); fail++; console.log("  FAIL - " + name + " (did not throw)"); }
  catch (e) { pass++; console.log("  ok   - " + name); }
}

(function run() {
  console.log("i18n.js — localization framework (#16–#18)");

  // ---- 0. starts on the bundled default locale --------------------------
  eq("default locale is en", getLocale(), "en");
  ok("i18n handle exposes the contract methods",
    typeof i18n.t === "function" &&
    typeof i18n.setLocale === "function" &&
    typeof i18n.getLocale === "function" &&
    typeof i18n.available === "function" &&
    typeof i18n.formatAmount === "function" &&
    typeof i18n.formatCurrency === "function");

  // ---- 1. plain lookup ---------------------------------------------------
  eq("t() resolves a known key", t("swap.submit"), "Swap safely");
  eq("t() resolves a nested-ish dotted key", t("nav.swap"), "swap");

  // ---- 2. interpolation --------------------------------------------------
  eq("t() interpolates a single {var}",
    t("swap.balance", { amount: "4.20" }), "balance 4.20");
  eq("t() interpolates multiple {vars}",
    t("swap.route", { from: "Ethereum", to: "Base" }), "Ethereum → Base");
  eq("t() leaves an unsupplied {var} intact",
    t("swap.route", { from: "Ethereum" }), "Ethereum → {to}");
  // {{ escapes to a literal brace
  registerLocale("test-esc", { greet: "show {{literal}} not {name}" });
  setLocale("test-esc");
  eq("t() escapes {{ to a literal brace",
    t("greet", { name: "Ada" }), "show {literal} not Ada");
  setLocale("en");

  // ---- 3. missing-key fallback ------------------------------------------
  eq("t() falls back to the raw key when missing",
    t("totally.missing.key"), "totally.missing.key");
  eq("t() returns empty string for empty/non-string key", t(""), "");
  ok("t() never returns undefined for a missing key",
    t("another.missing") !== undefined && t("another.missing") !== null);

  // ---- 4 & 6. register + switch + available() ---------------------------
  // A minimal `de` catalog as a contributor would drop in web/locales/de.json.
  registerLocale("de", {
    $meta: { code: "de", name: "German", nativeName: "Deutsch", dir: "ltr" },
    "swap.submit": "Sicher tauschen",
    "swap.route": "{from} → {to}",
  });
  const langs = available();
  eq("available() lists en first", langs[0], "en");
  ok("available() includes registered de", langs.includes("de"));
  ok("available() includes the escape test locale", langs.includes("test-esc"));

  setLocale("de");
  eq("setLocale switches getLocale", getLocale(), "de");
  eq("t() now reads the de catalog", t("swap.submit"), "Sicher tauschen");
  // a key missing from de falls back to the en catalog, not the raw key
  eq("t() falls back to en for a de-missing key",
    t("nav.swap"), "swap");

  // ---- 5. unknown locale is loud ----------------------------------------
  throws("setLocale on an unregistered code throws",
    () => setLocale("zz-not-registered"));
  eq("locale unchanged after a failed setLocale", getLocale(), "de");

  // ---- 7. locale-aware number / currency formatting ---------------------
  setLocale("en");
  const enAmount = formatAmount(1234.5);
  const enCurrency = formatCurrency(1234.5);
  eq("en formatAmount groups with ','", enAmount, "1,234.5");
  ok("en formatCurrency shows a USD sign", enCurrency.includes("$") && enCurrency.includes("1,234.5"));
  // stablecoin precision: pinned to 2 decimals
  eq("formatAmount pins 2 decimals for a stable token",
    formatAmount(1, "USDC"), "1.00");
  // crypto precision: up to 6 places for small amounts
  eq("formatAmount keeps precision for a small crypto amount",
    formatAmount(0.123456, "ETH"), "0.123456");
  ok("formatAmount returns an em-dash for non-finite input",
    formatAmount(NaN) === "—" && formatAmount(Infinity) === "—");

  // de must format the SAME number differently (decimal/grouping flip).
  setLocale("de");
  const deAmount = formatAmount(1234.5);
  ok("de formatAmount differs from en (locale really applied): " + deAmount,
    deAmount !== enAmount);
  ok("de formatAmount uses ',' as the decimal separator: " + deAmount,
    deAmount.includes(","));
  const deCurrency = formatCurrency(1234.5);
  ok("de formatCurrency differs from en: " + deCurrency,
    deCurrency !== enCurrency);

  // restore default for any later consumer
  setLocale("en");

  console.log("\n" + pass + " passed, " + fail + " failed");
  if (fail > 0) process.exit(1);
})();
