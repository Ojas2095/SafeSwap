// SafeSwap app shell — tabs (Swap | History | Settings), login (SIWE), settings,
// history, theme + i18n. Plain ES module, no bundler, no external deps.
//
// Ownership: this file + index.html. The four feature modules under web/lib/ are
// owned by other agents; we import them by their published contract and never
// reach inside them. Everything here degrades gracefully when a module is
// missing or throws (e.g. the static preview with no /api backend, no wallet,
// no login).
//
// ---------------------------------------------------------------------------
// MANUAL TEST CHECKLIST (no pytest — open web/index.html via the local server)
//   $ python3 run.py   # or: python3 server.py ; then visit http://localhost:8000
//
// Shell / tabs
//  [ ] Three tabs render: Swap, History, Settings. Swap is selected on load.
//  [ ] Click each tab -> only its panel is visible; aria-selected + tabindex track.
//  [ ] Keyboard: focus a tab, ArrowRight/ArrowLeft/Home/End move selection and
//      focus; Enter/Space activate; the active tab is the only one tabbable.
//  [ ] The canvas hero stays ABOVE the tabs and keeps animating on every tab.
//
// Swap (must be unchanged from before this shell existed)
//  [ ] Swap card + 5 safety gates render under the Swap panel.
//  [ ] "Swap safely" runs the gates; on a healthy market it ends green.
//  [ ] "show me an unsafe swap getting blocked" fails at the depeg gate (red).
//  [ ] After a green swap, a row appears in History (status "settled").
//  [ ] With no /api backend the local fallback animation still works + records.
//
// Login (SIWE) — works only after a wallet is connected; optional everywhere
//  [ ] No wallet: "Sign in" is hidden/absent; page fully usable.
//  [ ] Connect wallet -> "Sign in" appears.
//  [ ] Click "Sign in" -> session.signIn(...) -> shows short address + "Sign out".
//  [ ] "Sign out" clears it back to "Sign in"; nothing else breaks.
//  [ ] Reload while authed -> still shows signed-in (session persists).
//
// History
//  [ ] Empty state shows "No swaps yet" (i18n) when txStore.list() is empty.
//  [ ] Rows show from/to chains+tokens, amounts, status, and a relative time.
//  [ ] "Refresh" calls txStore.sync(location.origin); list re-renders; no throw
//      when the endpoint is absent.
//
// Settings (bound to settings module)
//  [ ] Slippage (bps), preferred chains (multi), theme, language render current
//      values from settings.get().
//  [ ] Changing theme applies <html data-theme> immediately (dark<->light).
//  [ ] Changing language calls i18n.setLocale + re-renders all data-i18n nodes.
//  [ ] Changing slippage/chains persists (reload keeps them).
//  [ ] "Reset to defaults" restores defaults and the UI reflects them.
//
// Robustness
//  [ ] Open the page with web/lib/* missing -> no uncaught errors; swap still
//      works; tabs still work; settings/history degrade to safe defaults.
// ---------------------------------------------------------------------------

"use strict";

// ---- soft module loading -------------------------------------------------
// Each feature module is optional at runtime. We import them dynamically so a
// missing/throwing module can't blank the whole page. Failures fall back to a
// tiny local no-op shim that satisfies the same contract.

const SHIMS = {
  session: {
    async signIn() { return null; },
    signOut() {},
    isAuthed() { return false; },
    getAccount() { return null; },
    getSession() { return null; },
  },
  txStore: {
    add() {},
    list() { return []; },
    clear() {},
    async sync() { return []; },
  },
  settings: {
    _v: { slippageBps: 50, preferredChains: [], theme: "dark", locale: "en" },
    get() { return { ...this._v }; },
    set(p) { Object.assign(this._v, p || {}); },
    reset() { this._v = { slippageBps: 50, preferredChains: [], theme: "dark", locale: "en" }; },
    subscribe() { return () => {}; },
  },
  i18n: {
    t(k) { return k; },
    setLocale() {},
    getLocale() { return "en"; },
    available() { return ["en"]; },
    formatAmount(n) { return String(n); },
    formatCurrency(n) { return "$" + n; },
  },
};

async function load(path, name) {
  // Test seam: a harness may inject fakes on window.__SAFESWAP_TEST_MODULES__.
  // No effect in the browser (the global is undefined there).
  const injected = typeof window !== "undefined" && window.__SAFESWAP_TEST_MODULES__;
  if (injected && injected[name]) return injected[name];
  try {
    const mod = await import(path);
    const exp = mod[name];
    return exp || SHIMS[name];
  } catch (_) {
    return SHIMS[name];
  }
}

// Resolve all four in parallel; never reject.
const [session, txStore, settings, i18n] = await Promise.all([
  load("./lib/session.js", "session"),
  load("./lib/tx-store.js", "txStore"),
  load("./lib/settings.js", "settings"),
  load("./lib/i18n.js", "i18n"),
]);

const $ = (id) => document.getElementById(id);
const ALL_CHAINS = ["Ethereum", "Base", "Arbitrum", "Optimism", "Polygon", "Solana"];

// ---- i18n -----------------------------------------------------------------
// Translate every [data-i18n] node's text and [data-i18n-attr] attributes.
function applyI18n(root = document) {
  root.querySelectorAll("[data-i18n]").forEach((el) => {
    const key = el.getAttribute("data-i18n");
    const out = safe(() => i18n.t(key), key);
    if (out != null) el.textContent = out;
  });
  root.querySelectorAll("[data-i18n-ph]").forEach((el) => {
    const key = el.getAttribute("data-i18n-ph");
    el.setAttribute("placeholder", safe(() => i18n.t(key), key));
  });
  root.querySelectorAll("[data-i18n-label]").forEach((el) => {
    const key = el.getAttribute("data-i18n-label");
    el.setAttribute("aria-label", safe(() => i18n.t(key), key));
  });
}

function safe(fn, fallback) {
  try {
    const v = fn();
    return v == null ? fallback : v;
  } catch (_) {
    return fallback;
  }
}

function t(key) { return safe(() => i18n.t(key), key); }

// ---- theme ----------------------------------------------------------------
function applyTheme(theme) {
  const mode = theme === "light" ? "light" : "dark";
  document.documentElement.setAttribute("data-theme", mode);
}

// ===========================================================================
// TABS
// ===========================================================================
function initTabs() {
  const tablist = $("tablist");
  if (!tablist) return;
  const tabs = Array.from(tablist.querySelectorAll('[role="tab"]'));
  const panels = tabs.map((tab) => $(tab.getAttribute("aria-controls")));

  function select(idx, focus) {
    tabs.forEach((tab, i) => {
      const on = i === idx;
      tab.setAttribute("aria-selected", on ? "true" : "false");
      tab.tabIndex = on ? 0 : -1;
      tab.classList.toggle("active", on);
      if (panels[i]) panels[i].hidden = !on;
    });
    if (focus && tabs[idx]) tabs[idx].focus();
    // Lazily refresh a panel when it becomes visible.
    const target = tabs[idx] && tabs[idx].getAttribute("aria-controls");
    if (target === "panel-history") renderHistory();
    if (target === "panel-settings") renderSettings();
  }

  tabs.forEach((tab, i) => {
    tab.addEventListener("click", () => select(i, false));
    tab.addEventListener("keydown", (e) => {
      let next = -1;
      if (e.key === "ArrowRight" || e.key === "ArrowDown") next = (i + 1) % tabs.length;
      else if (e.key === "ArrowLeft" || e.key === "ArrowUp") next = (i - 1 + tabs.length) % tabs.length;
      else if (e.key === "Home") next = 0;
      else if (e.key === "End") next = tabs.length - 1;
      else if (e.key === "Enter" || e.key === " ") { e.preventDefault(); select(i, true); return; }
      if (next >= 0) { e.preventDefault(); select(next, true); }
    });
  });

  select(0, false);
}

// ===========================================================================
// LOGIN (Sign-In-With-Ethereum / EIP-4361)
// ===========================================================================
function initLogin() {
  const btn = $("loginBtn");
  if (!btn) return;
  const wallet = window.SafeSwapWallet || null;

  function render() {
    const authed = safe(() => session.isAuthed(), false);
    if (authed) {
      const acct = safe(() => session.getAccount(), null) || "";
      btn.hidden = false;
      btn.disabled = false;
      btn.classList.add("authed");
      btn.dataset.state = "out";
      btn.textContent = "";
      const dot = document.createElement("span");
      dot.className = "wdot";
      const who = document.createElement("span");
      who.textContent = shortAddr(acct);
      const sep = document.createElement("span");
      sep.className = "sep";
      sep.textContent = "·";
      const out = document.createElement("span");
      out.className = "signout";
      out.textContent = t("auth.signout");
      btn.append(dot, who, sep, out);
      btn.title = acct;
      btn.setAttribute("aria-label", t("auth.signout") + " " + shortAddr(acct));
      return;
    }
    // Not authed: only offer Sign in once a wallet is connected.
    const connected = wallet ? safe(() => wallet.isConnected(), false) : false;
    btn.classList.remove("authed");
    btn.dataset.state = "in";
    btn.hidden = !connected;
    btn.disabled = !connected;
    btn.title = "";
    btn.textContent = t("auth.signin");
    btn.setAttribute("aria-label", t("auth.signin"));
  }

  btn.addEventListener("click", async () => {
    if (session.isAuthed()) {
      safe(() => session.signOut());
      render();
      return;
    }
    if (!wallet || !wallet.isConnected()) return;
    btn.disabled = true;
    try {
      await session.signIn({ address: wallet.getAccount(), provider: wallet.getProvider() });
    } catch (e) {
      // User rejected the SIWE signature, or session module errored. Stay graceful.
      console.info("[SafeSwap] sign-in cancelled: " + (e && e.message));
    }
    render();
  });

  // Keep the login control honest as the wallet connects/disconnects.
  if (wallet && typeof wallet.subscribe === "function") {
    wallet.subscribe(() => render());
  }
  // Re-expose so other late-arriving scripts can prompt a re-render.
  window.SafeSwapAuthRender = render;

  render();
}

function shortAddr(a) {
  if (!a || typeof a !== "string" || a.length <= 11) return a || "";
  return a.slice(0, 6) + "…" + a.slice(-4);
}

// ===========================================================================
// HISTORY
// ===========================================================================
function renderHistory() {
  const listEl = $("historyList");
  const emptyEl = $("historyEmpty");
  if (!listEl) return;
  const rows = safe(() => txStore.list(), []) || [];
  listEl.innerHTML = "";
  if (!rows.length) {
    if (emptyEl) emptyEl.hidden = false;
    listEl.hidden = true;
    return;
  }
  if (emptyEl) emptyEl.hidden = true;
  listEl.hidden = false;

  // Newest first.
  rows.slice().sort((a, b) => (b.ts || 0) - (a.ts || 0)).forEach((tx) => {
    listEl.appendChild(historyRow(tx));
  });
}

function historyRow(tx) {
  const li = document.createElement("li");
  li.className = "hist-row hist-" + (tx.status || "pending");

  const lead = document.createElement("div");
  lead.className = "hist-lead";
  const route = document.createElement("div");
  route.className = "hist-route mono";
  route.append(
    span(fmtAmt(tx.amountIn, tx.fromToken) + " " + (tx.fromToken || "")),
    arrow(),
    span(fmtAmt(tx.amountOut, tx.toToken) + " " + (tx.toToken || ""))
  );
  const chains = document.createElement("div");
  chains.className = "hist-chains mono";
  chains.textContent = (tx.fromChain || "?") + " → " + (tx.toChain || "?");
  lead.append(route, chains);

  const meta = document.createElement("div");
  meta.className = "hist-meta";
  const status = document.createElement("span");
  status.className = "hist-status hist-status-" + (tx.status || "pending");
  status.textContent = t("status." + (tx.status || "pending")) || (tx.status || "pending");
  const time = document.createElement("span");
  time.className = "hist-time mono";
  time.textContent = relTime(tx.ts);
  meta.append(status, time);

  li.append(lead, meta);
  return li;
}

function span(text) { const s = document.createElement("span"); s.textContent = text; return s; }
function arrow() { const s = document.createElement("span"); s.className = "hist-arrow"; s.textContent = "→"; return s; }

function fmtAmt(n, token) {
  if (n == null || n === "") return "—";
  return safe(() => i18n.formatAmount(Number(n), token), String(n));
}

function relTime(ts) {
  if (!ts) return "";
  const d = Date.now() - ts;
  if (d < 60000) return "just now";
  if (d < 3600000) return Math.floor(d / 60000) + "m ago";
  if (d < 86400000) return Math.floor(d / 3600000) + "h ago";
  return Math.floor(d / 86400000) + "d ago";
}

function initHistory() {
  const refresh = $("historyRefresh");
  if (refresh) {
    refresh.addEventListener("click", async () => {
      refresh.disabled = true;
      refresh.classList.add("spinning");
      try {
        await txStore.sync(location.origin);
      } catch (_) {
        // sync endpoint absent or offline — keep showing local rows.
      }
      refresh.disabled = false;
      refresh.classList.remove("spinning");
      renderHistory();
    });
  }
  renderHistory();
}

// ===========================================================================
// SETTINGS
// ===========================================================================
function renderSettings() {
  const cur = safe(() => settings.get(), SHIMS.settings.get());

  const slip = $("setSlippage");
  if (slip && document.activeElement !== slip) slip.value = cur.slippageBps;

  const theme = $("setTheme");
  if (theme) theme.value = cur.theme || "dark";

  const lang = $("setLocale");
  if (lang) {
    const codes = ["en", "es"];
    if (lang.dataset.filled !== codes.join(",")) {
      lang.innerHTML = "";
      codes.forEach((code) => {
        const o = document.createElement("option");
        o.value = code;
        o.textContent = code.toUpperCase();
        lang.appendChild(o);
      });
      lang.dataset.filled = codes.join(",");
    }
    lang.value = cur.locale || "en";
  }

  const chainsWrap = $("setChains");
  if (chainsWrap) {
    const pref = new Set(cur.preferredChains || []);
    if (!chainsWrap.dataset.filled) {
      ALL_CHAINS.forEach((c) => {
        const id = "chain-" + c.toLowerCase();
        const label = document.createElement("label");
        label.className = "chain-chip";
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.value = c;
        cb.id = id;
        const txt = document.createElement("span");
        txt.textContent = c;
        label.append(cb, txt);
        chainsWrap.appendChild(label);
        cb.addEventListener("change", () => {
          const chosen = Array.from(chainsWrap.querySelectorAll("input:checked")).map((x) => x.value);
          safe(() => settings.set({ preferredChains: chosen }));
        });
      });
      chainsWrap.dataset.filled = "1";
    }
    chainsWrap.querySelectorAll("input").forEach((cb) => { cb.checked = pref.has(cb.value); });
  }
}

function initSettings() {
  const slip = $("setSlippage");
  if (slip) {
    slip.addEventListener("change", () => {
      const bps = Math.max(0, Math.min(5000, parseInt(slip.value, 10) || 0));
      slip.value = bps;
      safe(() => settings.set({ slippageBps: bps }));
    });
  }

  const theme = $("setTheme");
  if (theme) {
    theme.addEventListener("change", () => {
      const v = theme.value === "light" ? "light" : "dark";
      safe(() => settings.set({ theme: v }));
      applyTheme(v);
    });
  }

  const lang = $("setLocale");
  if (lang) {
    lang.addEventListener("change", async () => {
      const code = lang.value;
      safe(() => settings.set({ locale: code }));
      if (code !== "en" && i18n.loadLocale) {
        try { await i18n.loadLocale(code); } catch (e) {}
      }
      safe(() => i18n.setLocale(code));
      applyI18n(document);
      // Re-render dynamic, non-data-i18n strings.
      renderHistory();
      if (window.SafeSwapAuthRender) window.SafeSwapAuthRender();
    });
  }

  const resetBtn = $("setReset");
  if (resetBtn) {
    resetBtn.addEventListener("click", () => {
      safe(() => settings.reset());
      const cur = safe(() => settings.get(), SHIMS.settings.get());
      applyTheme(cur.theme);
      safe(() => i18n.setLocale(cur.locale));
      applyI18n(document);
      renderSettings();
      renderHistory();
      if (window.SafeSwapAuthRender) window.SafeSwapAuthRender();
    });
  }

  // React to settings changed elsewhere (e.g. other tabs/modules).
  safe(() => settings.subscribe(() => {
    const cur = safe(() => settings.get(), SHIMS.settings.get());
    applyTheme(cur.theme);
    renderSettings();
  }));

  renderSettings();
}

// ===========================================================================
// SWAP -> HISTORY BRIDGE
// The inline swap IIFE calls window.SafeSwapOnSwap(detail) after a successful
// fill (one tiny added line — the swap logic itself is untouched). We translate
// that into a txStore record. Kept here so the inline script stays declarative.
// ===========================================================================
function initSwapBridge() {
  window.SafeSwapOnSwap = function (d) {
    if (!d) return;
    try {
      txStore.add({
        id: "tx_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
        fromChain: d.fromChain,
        fromToken: d.fromToken,
        toChain: d.toChain,
        toToken: d.toToken,
        amountIn: d.amountIn,
        amountOut: d.amountOut,
        status: d.status || "settled",
        ts: Date.now(),
      });
    } catch (_) {
      /* never let history recording break a completed swap */
    }
    // If History is the visible panel, reflect the new row immediately.
    const hp = $("panel-history");
    if (hp && !hp.hidden) renderHistory();
  };
}

// ===========================================================================
// BOOT
// ===========================================================================
async function boot() {
  const cur = safe(() => settings.get(), SHIMS.settings.get());
  applyTheme(cur.theme);
  if (cur.locale && cur.locale !== "en" && i18n.loadLocale) {
    try { await i18n.loadLocale(cur.locale); } catch (e) {}
  }
  safe(() => i18n.setLocale(cur.locale));
  applyI18n(document);

  initSwapBridge();
  initTabs();
  initLogin();
  initHistory();
  initSettings();
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", boot);
} else {
  boot();
}

// Exported for the test harness only (no effect in the browser).
export const __app = {
  applyTheme, applyI18n, renderHistory, renderSettings, shortAddr, relTime,
  _modules: { session, txStore, settings, i18n },
};
