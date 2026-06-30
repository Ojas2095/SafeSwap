// SafeSwap app-shell tests — plain node, no deps:  node web/app.test.mjs
//
// app.js touches the DOM, window, location, and dynamically imports the four
// web/lib/* feature modules. We give it a tiny faithful DOM + window shim and
// INJECT fake feature modules (via a global the test build of app.js reads), so
// we exercise the real shell logic: tabs, login gating, history rendering,
// settings binding, theme + i18n application, and the swap->history bridge.
//
// We test through app.js's exported __app helpers and by simulating DOM events
// on the elements the shell wires up.

import assert from "node:assert/strict";

// ---------------------------------------------------------------------------
// 1) Minimal DOM + window shim (only what app.js uses)
// ---------------------------------------------------------------------------
class ClassList {
  constructor() { this._s = new Set(); }
  add(...c) { c.forEach((x) => this._s.add(x)); }
  remove(...c) { c.forEach((x) => this._s.delete(x)); }
  toggle(c, on) { on ? this._s.add(c) : this._s.delete(c); }
  contains(c) { return this._s.has(c); }
  get value() { return [...this._s].join(" "); }
}

class El {
  constructor(tag) {
    this.tagName = (tag || "div").toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.attributes = {};
    this.dataset = {};
    this.classList = new ClassList();
    this.style = {};
    this._listeners = {};
    this._text = "";
    this._hidden = false;
    this.value = "";
    this.checked = false;
    this.disabled = false;
    this.tabIndex = 0;
    this.title = "";
    this.type = "";
    this.id = "";
  }
  // textContent: clears children, stores text
  get textContent() { return this._text; }
  set textContent(v) { this._text = v == null ? "" : String(v); this.children = []; }
  get innerHTML() { return ""; }
  set innerHTML(v) { if (v === "") this.children = []; }
  get hidden() { return this._hidden; }
  set hidden(v) { this._hidden = !!v; }
  get className() { return this.classList.value; }
  set className(v) {
    this.classList = new ClassList();
    String(v).split(/\s+/).filter(Boolean).forEach((c) => this.classList.add(c));
  }
  setAttribute(k, v) {
    this.attributes[k] = String(v);
    if (k === "data-theme") this._theme = String(v);
    if (k === "placeholder") this.placeholder = String(v);
    if (k === "aria-label") this.ariaLabel = String(v);
  }
  getAttribute(k) { return k in this.attributes ? this.attributes[k] : null; }
  hasAttribute(k) { return k in this.attributes; }
  appendChild(c) { c.parentNode = this; this.children.push(c); registry.indexById(c); return c; }
  append(...cs) { cs.forEach((c) => this.appendChild(c)); }
  addEventListener(type, fn) { (this._listeners[type] || (this._listeners[type] = [])).push(fn); }
  dispatch(type, ev = {}) {
    (this._listeners[type] || []).slice().forEach((fn) => fn({ preventDefault() {}, ...ev }));
  }
  focus() { registry.activeElement = this; }
  _descendants() {
    const out = [];
    const walk = (n) => n.children.forEach((c) => { out.push(c); walk(c); });
    walk(this);
    return out;
  }
  _matches(sel) {
    if (sel.startsWith("[") && sel.endsWith("]")) {
      const inner = sel.slice(1, -1);
      if (inner.includes("=")) {
        const [k, raw] = inner.split("=");
        return this.getAttribute(k) === raw.replace(/['"]/g, "");
      }
      return this.hasAttribute(inner);
    }
    if (sel.includes(":checked")) {
      const base = sel.replace(":checked", "");
      return (base === "input" ? this.tagName === "INPUT" : true) && this.checked;
    }
    if (sel === "input") return this.tagName === "INPUT";
    return false;
  }
  querySelectorAll(sel) {
    // Support comma-free single selectors used by app.js.
    return this._descendants().filter((n) => n._matches(sel));
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
}

const registry = {
  byId: {},
  activeElement: null,
  indexById(el) { if (el.id) this.byId[el.id] = el; },
};

function mkDoc() {
  const documentElement = new El("html");
  const doc = {
    readyState: "complete",
    documentElement,
    get activeElement() { return registry.activeElement; },
    createElement: (t) => new El(t),
    getElementById: (id) => registry.byId[id] || null,
    querySelectorAll: (sel) => documentElement.querySelectorAll(sel),
    querySelector: (sel) => documentElement.querySelector(sel),
    addEventListener() {},
  };
  return doc;
}

// Build the subset of index.html that app.js queries.
function buildPage(doc) {
  registry.byId = {};
  const body = new El("body");
  doc.documentElement.appendChild(body);

  const mk = (tag, id, attrs = {}) => {
    const e = new El(tag);
    e.id = id;
    Object.entries(attrs).forEach(([k, v]) => {
      if (k === "role" || k.startsWith("aria-") || k.startsWith("data-")) e.setAttribute(k, v);
      else e[k] = v;
    });
    body.appendChild(e);
    return e;
  };

  // login
  mk("button", "loginBtn", { hidden: true });

  // tablist + tabs + panels
  const tablist = mk("div", "tablist", { role: "tablist" });
  const mkTab = (id, controls, selected) => {
    const tab = new El("button");
    tab.id = id;
    tab.setAttribute("role", "tab");
    tab.setAttribute("aria-controls", controls);
    tab.setAttribute("aria-selected", selected ? "true" : "false");
    tab.tabIndex = selected ? 0 : -1;
    tablist.appendChild(tab);
    return tab;
  };
  const tSwap = mkTab("tab-swap", "panel-swap", true);
  const tHist = mkTab("tab-history", "panel-history", false);
  const tSet = mkTab("tab-settings", "panel-settings", false);
  mk("div", "panel-swap", { role: "tabpanel" });
  const ph = mk("div", "panel-history", { role: "tabpanel" }); ph.hidden = true;
  const ps = mk("div", "panel-settings", { role: "tabpanel" }); ps.hidden = true;

  // history
  mk("ul", "historyList");
  mk("div", "historyEmpty");
  mk("button", "historyRefresh");

  // settings
  mk("input", "setSlippage", { type: "number" });
  mk("select", "setTheme");
  mk("select", "setLocale");
  mk("div", "setChains");
  mk("button", "setReset");

  return { body, tablist, tabs: [tSwap, tHist, tSet], panels: [doc.getElementById("panel-swap"), ph, ps] };
}

// ---------------------------------------------------------------------------
// 2) Fake feature modules (injected) — match the published contracts
// ---------------------------------------------------------------------------
function makeFakeStore() {
  let mem = {};
  const fakeLocal = {
    getItem: (k) => (k in mem ? mem[k] : null),
    setItem: (k, v) => { mem[k] = String(v); },
    removeItem: (k) => { delete mem[k]; },
  };
  return { mem: () => mem, fakeLocal };
}

function makeFakes() {
  let authed = false, acct = null;
  const session = {
    async signIn({ address }) { authed = true; acct = address; return { address }; },
    signOut() { authed = false; acct = null; },
    isAuthed() { return authed; },
    getAccount() { return acct; },
    getSession() { return authed ? { address: acct } : null; },
  };

  let txs = [];
  let syncCalls = [];
  const txStore = {
    add(tx) { txs.push(tx); },
    list() { return txs.slice(); },
    clear() { txs = []; },
    async sync(baseUrl) { syncCalls.push(baseUrl); return txs.slice(); },
    _syncCalls: () => syncCalls,
  };

  let cfg = { slippageBps: 50, preferredChains: ["Ethereum"], theme: "dark", locale: "en" };
  const subs = new Set();
  const settings = {
    get() { return { ...cfg }; },
    set(p) { cfg = { ...cfg, ...(p || {}) }; subs.forEach((f) => f(cfg)); },
    reset() { cfg = { slippageBps: 50, preferredChains: [], theme: "dark", locale: "en" }; subs.forEach((f) => f(cfg)); },
    subscribe(fn) { subs.add(fn); return () => subs.delete(fn); },
  };

  const DICT = {
    en: { "auth.signin": "Sign in", "auth.signout": "Sign out", "tab.swap": "Swap", "history.empty": "No swaps yet" },
    es: { "auth.signin": "Entrar", "auth.signout": "Salir", "tab.swap": "Cambio", "history.empty": "Sin operaciones" },
  };
  let locale = "en";
  const i18n = {
    t(k) { return (DICT[locale] && DICT[locale][k]) || k; },
    setLocale(c) { if (DICT[c]) locale = c; },
    getLocale() { return locale; },
    available() { return Object.keys(DICT); },
    formatAmount(n) { return Number(n).toLocaleString("en-US", { maximumFractionDigits: 4 }); },
    formatCurrency(n) { return "$" + Number(n).toFixed(2); },
  };

  return { session, txStore, settings, i18n };
}

// ---------------------------------------------------------------------------
// 3) Wire globals, inject fakes, import app.js
// ---------------------------------------------------------------------------
const fakes = makeFakes();
const doc = mkDoc();
const page = buildPage(doc);

// Fake wallet (EIP-6963-ish handle) — starts disconnected.
let walletConnected = false;
let walletAccount = "0xAbC1230000000000000000000000000000009999";
const walletSubs = [];
const fakeWallet = {
  isConnected() { return walletConnected; },
  getAccount() { return walletConnected ? walletAccount : null; },
  getProvider() { return walletConnected ? { request: async () => "0xsig" } : null; },
  subscribe(fn) { walletSubs.push(fn); return () => {}; },
  _emit() { walletSubs.forEach((f) => f({})); },
};

globalThis.document = doc;
globalThis.location = { origin: "http://localhost:8000" };
globalThis.window = {
  document: doc,
  location: globalThis.location,
  SafeSwapWallet: fakeWallet,
  matchMedia: () => ({ matches: false }),
  // The TEST build of app.js reads window.__SAFESWAP_TEST_MODULES__ to inject fakes.
  __SAFESWAP_TEST_MODULES__: fakes,
};
globalThis.console = console;

// app.js uses bare `document`/`window`/`location`; the globals above satisfy that.
const appUrl = new URL("./app.js", import.meta.url).href;
const { __app } = await import(appUrl);

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------
let passed = 0;
async function ok(name, fn) {
  try { await fn(); passed++; console.log("  ok  - " + name); }
  catch (e) { console.log("  FAIL- " + name + "\n      " + (e && e.message)); throw e; }
}
const $ = (id) => doc.getElementById(id);

// ---------------------------------------------------------------------------
// TESTS
// ---------------------------------------------------------------------------
console.log("app shell tests");

await ok("the injected fakes are the modules app.js uses", () => {
  assert.equal(__app._modules.session, fakes.session);
  assert.equal(__app._modules.txStore, fakes.txStore);
  assert.equal(__app._modules.settings, fakes.settings);
  assert.equal(__app._modules.i18n, fakes.i18n);
});

await ok("boot applied theme + locale from settings", () => {
  assert.equal(doc.documentElement.getAttribute("data-theme"), "dark");
  assert.equal(fakes.i18n.getLocale(), "en");
});

await ok("applyTheme writes data-theme (dark/light, defaulting unknown to dark)", () => {
  __app.applyTheme("light");
  assert.equal(doc.documentElement.getAttribute("data-theme"), "light");
  __app.applyTheme("bogus");
  assert.equal(doc.documentElement.getAttribute("data-theme"), "dark");
});

await ok("shortAddr shortens long 0x addresses, passes short ones through", () => {
  assert.equal(__app.shortAddr("0xAbC1230000000000000000000000000000009999"), "0xAbC1…9999");
  assert.equal(__app.shortAddr("0x1234"), "0x1234");
  assert.equal(__app.shortAddr(null), "");
});

await ok("relTime formats absolute dates using Intl.DateTimeFormat", () => {
  const ts = Date.now();
  const expected = new Intl.DateTimeFormat("en", {
    month: "short", day: "numeric", hour: "numeric", minute: "2-digit"
  }).format(new Date(ts));
  assert.equal(__app.relTime(ts), expected);
  assert.equal(__app.relTime(0), "");
});

await ok("tabs: Swap selected on load; only its panel visible", () => {
  assert.equal(page.tabs[0].getAttribute("aria-selected"), "true");
  assert.equal(page.tabs[0].tabIndex, 0);
  assert.equal(page.tabs[1].tabIndex, -1);
  assert.equal($("panel-swap").hidden, false);
  assert.equal($("panel-history").hidden, true);
  assert.equal($("panel-settings").hidden, true);
});

await ok("tabs: clicking History shows its panel and updates aria/tabindex", () => {
  page.tabs[1].dispatch("click");
  assert.equal(page.tabs[1].getAttribute("aria-selected"), "true");
  assert.equal(page.tabs[1].tabIndex, 0);
  assert.equal(page.tabs[0].getAttribute("aria-selected"), "false");
  assert.equal($("panel-history").hidden, false);
  assert.equal($("panel-swap").hidden, true);
});

await ok("tabs: ArrowRight from Swap moves selection+focus to History", () => {
  page.tabs[0].dispatch("click"); // back to swap
  page.tabs[0].dispatch("keydown", { key: "ArrowRight" });
  assert.equal(page.tabs[1].getAttribute("aria-selected"), "true");
  assert.equal(registry.activeElement, page.tabs[1]);
});

await ok("tabs: End selects last (Settings), Home selects first (Swap)", () => {
  page.tabs[0].dispatch("keydown", { key: "End" });
  assert.equal(page.tabs[2].getAttribute("aria-selected"), "true");
  page.tabs[2].dispatch("keydown", { key: "Home" });
  assert.equal(page.tabs[0].getAttribute("aria-selected"), "true");
});

await ok("login: hidden with no wallet connected, no session", () => {
  // wallet starts disconnected
  window.SafeSwapAuthRender();
  assert.equal($("loginBtn").hidden, true);
  assert.equal(__app._modules.session.isAuthed(), false);
});

await ok("login: 'Sign in' appears once a wallet connects", () => {
  walletConnected = true;
  fakeWallet._emit();           // wallet subscriber -> SafeSwapAuthRender
  window.SafeSwapAuthRender();
  assert.equal($("loginBtn").hidden, false);
  assert.equal($("loginBtn").textContent, fakes.i18n.t("auth.signin"));
});

await ok("login: clicking Sign in calls session.signIn with wallet address + provider", async () => {
  await Promise.resolve($("loginBtn").dispatch("click"));
  await new Promise((r) => setTimeout(r, 0)); // let the async click handler resolve
  assert.equal(fakes.session.isAuthed(), true);
  assert.equal(fakes.session.getAccount(), walletAccount);
});

await ok("login: authed button shows short address + Sign out, and signs out on click", () => {
  window.SafeSwapAuthRender();
  const btn = $("loginBtn");
  assert.ok(btn.classList.contains("authed"));
  const txt = btn.children.map((c) => c.textContent).join("|");
  assert.ok(txt.includes("0xAbC1…9999"), "expected short addr in button, got: " + txt);
  assert.ok(txt.includes(fakes.i18n.t("auth.signout")));
  btn.dispatch("click");
  assert.equal(fakes.session.isAuthed(), false);
});

await ok("history: empty state shown when txStore.list() is empty", () => {
  fakes.txStore.clear();
  __app.renderHistory();
  assert.equal($("historyEmpty").hidden, false);
  assert.equal($("historyList").hidden, true);
});

await ok("swap bridge: SafeSwapOnSwap records a tx and history renders it", () => {
  window.SafeSwapOnSwap({
    fromChain: "Ethereum", fromToken: "ETH",
    toChain: "Base", toToken: "USDC",
    amountIn: 1, amountOut: 3396.6, status: "settled",
  });
  const rows = fakes.txStore.list();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].fromChain, "Ethereum");
  assert.equal(rows[0].toToken, "USDC");
  assert.equal(rows[0].status, "settled");
  assert.ok(rows[0].id && rows[0].ts, "tx needs id + ts");
  __app.renderHistory();
  assert.equal($("historyEmpty").hidden, true);
  assert.equal($("historyList").hidden, false);
  assert.equal($("historyList").children.length, 1);
});

await ok("history: Refresh calls txStore.sync(location.origin)", async () => {
  $("historyRefresh").dispatch("click");
  await new Promise((r) => setTimeout(r, 0));
  const calls = fakes.txStore._syncCalls();
  assert.equal(calls[calls.length - 1], "http://localhost:8000");
});

await ok("settings: slippage change persists via settings.set (clamped)", () => {
  const slip = $("setSlippage");
  slip.value = "9999";
  slip.dispatch("change");
  assert.equal(fakes.settings.get().slippageBps, 5000); // clamped to max
  assert.equal(slip.value, 5000);
});

await ok("settings: theme change applies immediately + persists", () => {
  const theme = $("setTheme");
  theme.value = "light";
  theme.dispatch("change");
  assert.equal(fakes.settings.get().theme, "light");
  assert.equal(doc.documentElement.getAttribute("data-theme"), "light");
});

await ok("settings: language select is populated from i18n.available()", () => {
  __app.renderSettings();
  const lang = $("setLocale");
  const codes = lang.children.map((o) => o.value);
  assert.deepEqual(codes.sort(), ["en", "es"]);
});

await ok("settings: language change calls i18n.setLocale + re-applies data-i18n", () => {
  // give the swap tab a data-i18n node to translate
  const node = new El("span");
  node.setAttribute("data-i18n", "tab.swap");
  $("panel-swap").appendChild(node);
  const lang = $("setLocale");
  lang.value = "es";
  lang.dispatch("change");
  assert.equal(fakes.i18n.getLocale(), "es");
  assert.equal(node.textContent, "Cambio"); // tab.swap in es
});

await ok("settings: preferred chains checkboxes reflect + write settings", () => {
  __app.renderSettings();
  const wrap = $("setChains");
  const boxes = wrap.querySelectorAll("input");
  assert.equal(boxes.length, 6); // ALL_CHAINS
  // Ethereum was preferred initially -> its box is checked
  const eth = boxes.find((b) => b.value === "Ethereum");
  assert.equal(eth.checked, true);
  // toggle Base on
  const base = boxes.find((b) => b.value === "Base");
  base.checked = true;
  base.dispatch("change");
  assert.ok(fakes.settings.get().preferredChains.includes("Base"));
});

await ok("settings: reset restores defaults and re-applies theme + i18n", () => {
  fakes.settings.set({ theme: "light", locale: "es", slippageBps: 100 });
  $("setReset").dispatch("click");
  const cur = fakes.settings.get();
  assert.equal(cur.theme, "dark");
  assert.equal(cur.slippageBps, 50);
  assert.deepEqual(cur.preferredChains, []);
  assert.equal(doc.documentElement.getAttribute("data-theme"), "dark");
});

console.log("\n" + passed + " checks passed");
