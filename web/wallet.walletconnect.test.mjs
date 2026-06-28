// SafeSwap — WalletConnect integration test for wallet.js (Integration #7).
//
// Pure Node, no deps:  node web/wallet.walletconnect.test.mjs
//
// Verifies, without any network access:
//   1. The existing EIP-6963 discovery + connect + signIntent still work
//      (regression guard — Integration #7 must not break them).
//   2. getWalletConnectProjectId / walletConnectStatus read
//      window.SAFESWAP_WC_PROJECT_ID and report the right state.
//   3. connectWalletConnect() REJECTS (does not throw synchronously) with an
//      actionable "Set a WalletConnect projectId" message when unset.
//   4. With a projectId set AND an EthereumProvider injected via the UMD-global
//      path, connectWalletConnect() calls EthereumProvider.init({...}),
//      provider.connect(), and routes the EIP-1193 provider through the shared
//      wallet handle so account + chainId are exposed and signIntent works
//      over the WalletConnect provider (eth_signTypedData_v4).
//
// The real CDN relay handshake needs a browser + a live projectId, so it is
// covered by the MANUAL TEST note in wallet.js, not here.

import {
  createWallet,
  discoverProviders,
  shortenAddress,
  walletConnectStatus,
  getWalletConnectProjectId,
  connectWalletConnect,
} from "./wallet.js";

let pass = 0;
let fail = 0;
function ok(name, cond) {
  if (cond) { pass++; console.log("  ok   - " + name); }
  else { fail++; console.log("  FAIL - " + name); }
}
async function rejects(name, fn, matchSubstr) {
  try {
    await fn();
    fail++; console.log("  FAIL - " + name + " (did not reject)");
  } catch (e) {
    const msg = (e && e.message) || String(e);
    const good = !matchSubstr || msg.includes(matchSubstr);
    if (good) { pass++; console.log("  ok   - " + name); }
    else { fail++; console.log("  FAIL - " + name + " (wrong message: " + msg + ")"); }
  }
}

// --- minimal window stub with EIP-6963 event plumbing ---------------------
function makeWindow() {
  const listeners = {};
  return {
    SAFESWAP_WC_PROJECT_ID: undefined,
    location: { origin: "http://localhost:8000" },
    addEventListener(type, cb) { (listeners[type] = listeners[type] || []).push(cb); },
    removeEventListener(type, cb) {
      listeners[type] = (listeners[type] || []).filter((f) => f !== cb);
    },
    dispatchEvent(ev) {
      (listeners[ev.type] || []).slice().forEach((cb) => cb(ev));
      return true;
    },
  };
}

// --- mock EIP-1193 provider -----------------------------------------------
function makeProvider(addr, chain) {
  const handlers = {};
  return {
    calls: [],
    request({ method, params }) {
      this.calls.push({ method, params });
      if (method === "eth_requestAccounts") return Promise.resolve([addr]);
      if (method === "eth_chainId") return Promise.resolve(chain);
      if (method === "eth_signTypedData_v4") return Promise.resolve("0xSIGNED");
      return Promise.resolve(null);
    },
    on(type, cb) { (handlers[type] = handlers[type] || []).push(cb); },
    _emit(type, arg) { (handlers[type] || []).forEach((cb) => cb(arg)); },
  };
}

(async function run() {
  console.log("wallet.js — WalletConnect integration (#7)");

  // ---- 1. regression: discovery + connect + sign still work --------------
  {
    const win = makeWindow();
    const p = makeProvider("0xAbCdEf0000000000000000000000000000001234", "0x1");
    // announce an injected wallet on the next requestProvider dispatch
    win.addEventListener("eip6963:requestProvider", () => {
      win.dispatchEvent({
        type: "eip6963:announceProvider",
        detail: { info: { uuid: "u1", name: "MockWallet" }, provider: p },
      });
    });
    const found = discoverProviders(win);
    ok("EIP-6963 discovery finds the injected wallet", found.length === 1 && found[0].info.name === "MockWallet");

    const w = createWallet();
    const res = await w.connect(p);
    ok("connect() exposes account", res.account === "0xAbCdEf0000000000000000000000000000001234");
    ok("connect() exposes chainId", res.chainId === "0x1");
    const sig = await w.signIntent({ domain: {}, types: {}, primaryType: "X", message: {} });
    ok("signIntent() returns a signature", sig === "0xSIGNED");
    ok("signIntent used eth_signTypedData_v4", p.calls.some((c) => c.method === "eth_signTypedData_v4"));
    ok("shortenAddress shortens", shortenAddress(res.account) === "0xAbCd…1234");
  }

  // ---- 2. projectId reading + status -------------------------------------
  {
    const win = makeWindow();
    ok("getWalletConnectProjectId empty when unset", getWalletConnectProjectId(win) === "");
    const s0 = walletConnectStatus(win);
    ok("status.unavailable when unset", s0.available === false);
    ok("status.label is the actionable prompt", s0.label === "Set a WalletConnect projectId");

    win.SAFESWAP_WC_PROJECT_ID = "  abc123  ";
    ok("getWalletConnectProjectId trims", getWalletConnectProjectId(win) === "abc123");
    const s1 = walletConnectStatus(win);
    ok("status.available when set", s1.available === true && s1.label === "WalletConnect");
  }

  // ---- 3. no projectId -> rejects (does not throw sync), actionable msg ---
  {
    const win = makeWindow(); // SAFESWAP_WC_PROJECT_ID undefined
    // Calling it must return a promise, not throw synchronously.
    let returnedPromise = false;
    let r;
    try { r = connectWalletConnect({ win }); returnedPromise = r && typeof r.then === "function"; }
    catch (_) { returnedPromise = false; }
    ok("connectWalletConnect returns a promise (no sync throw)", returnedPromise);
    await rejects(
      "connectWalletConnect rejects with 'Set a WalletConnect projectId'",
      () => r,
      "Set a WalletConnect projectId"
    );
  }

  // ---- 4. projectId set + injected EthereumProvider -> full WC flow -------
  {
    const win = makeWindow();
    win.SAFESWAP_WC_PROJECT_ID = "live_project_id";

    // The WC EIP-1193 provider the relay would hand back.
    const wcProvider = makeProvider("0xWC00000000000000000000000000000000005678".toLowerCase(), "0x2105");
    wcProvider.connectCalled = false;
    wcProvider.connect = function () { this.connectCalled = true; return Promise.resolve(); };

    // Stub EthereumProvider via the UMD-global path that loadEthereumProvider()
    // checks first — so no network/CDN import happens in this test.
    let initArgs = null;
    const FakeEthereumProvider = {
      init(args) { initArgs = args; return Promise.resolve(wcProvider); },
    };
    // resolveWin() with no arg falls back to global `window`; expose the stub there.
    globalThis.window = win;
    win.WalletConnectEthereumProvider = { EthereumProvider: FakeEthereumProvider };

    const handle = createWallet();
    const res = await connectWalletConnect({ wallet: handle, win });

    ok("EthereumProvider.init received the projectId", initArgs && initArgs.projectId === "live_project_id");
    ok("init requested showQrModal", initArgs && initArgs.showQrModal === true);
    ok("init listed eth_signTypedData_v4", initArgs && initArgs.optionalMethods.includes("eth_signTypedData_v4"));
    ok("init listed SafeSwap chains (incl Base 8453)", initArgs && initArgs.optionalChains.includes(8453));
    ok("provider.connect() was called (opens modal)", wcProvider.connectCalled === true);
    ok("WC account exposed via shared handle", res.account === handle.getAccount());
    ok("WC chainId exposed", res.chainId === "0x2105");

    // sign over the WC provider
    const sig = await handle.signIntent({ domain: {}, types: {}, primaryType: "X", message: {} });
    ok("signIntent works over the WC provider", sig === "0xSIGNED");
    ok("WC signIntent used eth_signTypedData_v4", wcProvider.calls.some((c) => c.method === "eth_signTypedData_v4"));

    // live events propagate (accountsChanged via the bound EIP-1193 events)
    wcProvider._emit("accountsChanged", ["0xNEWACCOUNT"]);
    ok("accountsChanged updates the account", handle.getAccount() === "0xNEWACCOUNT");

    delete globalThis.window;
  }

  console.log("\n" + pass + " passed, " + fail + " failed");
  if (fail > 0) process.exit(1);
})();
