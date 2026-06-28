// SafeSwap wallet — connect any wallet, no build step.
//
// A plain ES module (no bundler, no dependencies). It does three things:
//   1. EIP-6963 provider discovery  — find every injected wallet, not just
//      window.ethereum, by dispatching `eip6963:requestProvider` and
//      collecting the `eip6963:announceProvider` events wallets fire back.
//   2. connect(provider)            — eth_requestAccounts + eth_chainId,
//      then expose the connected account + chainId and keep them fresh as the
//      user switches accounts/chains in their wallet.
//   3. signIntent(typedData)        — sign a SafeSwap intent via
//      eth_signTypedData_v4 (EIP-712).
//
// It also wires REAL WalletConnect v2 (connectWalletConnect): the
// @walletconnect/ethereum-provider package is pulled from a CDN as an ES module
// at call time, EthereumProvider.init() opens the QR modal, and the resulting
// EIP-1193 provider is fed straight into the same connect() path — so account,
// chainId, live events, and signIntent all work over WalletConnect too.
//
// The page must keep working with NO wallet installed: discoverProviders()
// returns [] and the header button shows "No wallet found" (see index.html).
//
// -------------------------------------------------------------------------
// MANUAL TEST (browser):
//   1. `python3 run.py` (or `python3 server.py`) and open http://localhost:8000
//   2. With MetaMask/Rabbit/Coinbase installed: click "Connect wallet" in the
//      header. A menu lists every discovered wallet. Pick one, approve in the
//      wallet popup. The button should now show a shortened address (0xAbCd…1234).
//   3. Switch the active account or network inside the wallet — the button
//      label should update automatically (accountsChanged / chainChanged).
//   4. With NO wallet installed (e.g. a clean private window): the button reads
//      "No wallet found" and is disabled; the swap form still quotes & runs the
//      local fallback. Nothing throws in the console.
//   5. `window.SafeSwapWallet.getAccount()` in the console returns the address
//      (or null); the swap POST body then carries `account` (see index.html).
//
//   6. WalletConnect: in the wallet menu, click the "WalletConnect" item.
//      - If no projectId is set (window.SAFESWAP_WC_PROJECT_ID is empty), the
//        flow does NOT throw to the page — it rejects with the actionable
//        message "Set a WalletConnect projectId …" which the menu surfaces.
//      - With a projectId set (see the TODO below), a QR modal appears. Scan it
//        with a mobile wallet (or pick a desktop wallet); on approval the header
//        button shows the connected address and a swap can be signed over WC.
//
// SETTING THE PROJECT ID (one-time, manual): WalletConnect requires a free
// projectId from https://cloud.walletconnect.com (now Reown). Either:
//   (a) add  <script>window.SAFESWAP_WC_PROJECT_ID = "your_id_here";</script>
//       to web/index.html BEFORE the module script, or
//   (b) set it from the devtools console:  window.SAFESWAP_WC_PROJECT_ID = "…"
//       then re-open the wallet menu.
//
// Automated (Node, headless) test lives in the module's test harness
// (wallet.test.mjs): stubs `window` + a mock EIP-1193 provider and exercises
// discoverProviders / connect / signIntent / the WalletConnect projectId guard
// (the real relay handshake needs a browser + a live projectId, so it is only
// covered by the manual test above).
// -------------------------------------------------------------------------

"use strict";

// EIP-6963 event names (https://eips.ethereum.org/EIPS/eip-6963).
const REQUEST = "eip6963:requestProvider";
const ANNOUNCE = "eip6963:announceProvider";

// Resolve the window-like object. In a browser this is the real `window`;
// the test harness passes a stub. Falls back to a no-op so importing the
// module never throws in a non-DOM context (graceful by construction).
function resolveWin(win) {
  if (win) return win;
  if (typeof window !== "undefined") return window;
  return null;
}

/**
 * EIP-6963 discovery. Synchronously collects every wallet that responds to a
 * `requestProvider` dispatch. Injected wallets answer synchronously during the
 * dispatch, so this returns a populated list without awaiting.
 *
 * @param {Window} [win] window-like target (defaults to global window).
 * @returns {Array<{info: object, provider: object}>} discovered wallets,
 *   deduped by info.uuid. Empty array when no wallet is present.
 */
export function discoverProviders(win) {
  const w = resolveWin(win);
  if (!w || typeof w.addEventListener !== "function") return [];

  const found = [];
  const seen = new Set();

  const onAnnounce = (event) => {
    const detail = event && event.detail;
    if (!detail || !detail.info || !detail.provider) return;
    const uuid = detail.info.uuid;
    if (uuid && seen.has(uuid)) return; // dedupe by uuid
    if (uuid) seen.add(uuid);
    found.push({ info: detail.info, provider: detail.provider });
  };

  w.addEventListener(ANNOUNCE, onAnnounce);
  try {
    w.dispatchEvent(new CustomEvent(REQUEST));
  } finally {
    w.removeEventListener(ANNOUNCE, onAnnounce);
  }
  return found;
}

/**
 * Begin *listening* for wallet announcements and re-announce on every
 * subsequent request. Returns an unsubscribe function. Useful when a wallet
 * is installed/initialized after first paint. The callback receives the full
 * deduped list each time it changes.
 *
 * @param {(wallets: Array) => void} onChange
 * @param {Window} [win]
 * @returns {() => void} unsubscribe
 */
export function watchProviders(onChange, win) {
  const w = resolveWin(win);
  if (!w || typeof w.addEventListener !== "function") return () => {};
  const seen = new Set();
  const found = [];
  const onAnnounce = (event) => {
    const detail = event && event.detail;
    if (!detail || !detail.info || !detail.provider) return;
    const uuid = detail.info.uuid;
    if (uuid && seen.has(uuid)) return;
    if (uuid) seen.add(uuid);
    found.push({ info: detail.info, provider: detail.provider });
    try {
      onChange(found.slice());
    } catch (_) {
      /* swallow listener errors — never break the page */
    }
  };
  w.addEventListener(ANNOUNCE, onAnnounce);
  w.dispatchEvent(new CustomEvent(REQUEST));
  return () => w.removeEventListener(ANNOUNCE, onAnnounce);
}

/**
 * Shorten a 0x address for display: 0xABCD…1234.
 * @param {string} addr
 * @returns {string}
 */
export function shortenAddress(addr) {
  if (!addr || typeof addr !== "string") return "";
  if (addr.length <= 11) return addr;
  return addr.slice(0, 6) + "…" + addr.slice(-4);
}

/**
 * A connected-wallet handle. One per page is plenty; the module also exports a
 * shared default (see bottom) that index.html attaches to window.SafeSwapWallet.
 */
export function createWallet() {
  let provider = null;
  let account = null;
  let chainId = null;
  const subscribers = new Set();

  function notify() {
    for (const cb of subscribers) {
      try {
        cb({ account, chainId, provider });
      } catch (_) {
        /* never let a subscriber break the wallet */
      }
    }
  }

  // Wire EIP-1193 events so the exposed account/chainId stay live.
  function bindProviderEvents(p) {
    if (!p || typeof p.on !== "function") return;
    p.on("accountsChanged", (accounts) => {
      account = accounts && accounts.length ? accounts[0] : null;
      notify();
    });
    p.on("chainChanged", (cid) => {
      chainId = cid || null;
      notify();
    });
    // Some wallets emit `disconnect` — treat as a full reset.
    p.on("disconnect", () => {
      account = null;
      notify();
    });
  }

  return {
    /**
     * Connect to an EIP-1193 provider. Prompts the wallet for accounts, reads
     * the current chain, and starts tracking live changes.
     * @param {object} p an EIP-1193 provider (provider.request(...)).
     * @returns {Promise<{account: string, chainId: string}>}
     */
    async connect(p) {
      if (!p || typeof p.request !== "function") {
        throw new Error("No EIP-1193 provider supplied");
      }
      provider = p;
      const accounts = await p.request({ method: "eth_requestAccounts" });
      if (!accounts || !accounts.length) {
        throw new Error("Wallet returned no accounts");
      }
      account = accounts[0];
      chainId = await p.request({ method: "eth_chainId" });
      bindProviderEvents(p);
      notify();
      return { account, chainId };
    },

    /** @returns {string|null} the connected address, or null. */
    getAccount() {
      return account;
    },

    /** @returns {string|null} the current chainId (hex string), or null. */
    getChainId() {
      return chainId;
    },

    /** @returns {object|null} the underlying EIP-1193 provider, or null. */
    getProvider() {
      return provider;
    },

    /** @returns {boolean} */
    isConnected() {
      return Boolean(account);
    },

    /**
     * Sign a SafeSwap intent as EIP-712 typed data.
     * @param {object} typedData a full EIP-712 payload {domain, types, primaryType, message}.
     * @returns {Promise<string>} the signature (0x...).
     */
    async signIntent(typedData) {
      if (!provider || !account) {
        throw new Error("Wallet not connected — call connect() first");
      }
      // eth_signTypedData_v4 expects [address, jsonString].
      return provider.request({
        method: "eth_signTypedData_v4",
        params: [account, JSON.stringify(typedData)],
      });
    },

    /** Forget the current connection (local only; wallets have no logout RPC). */
    disconnect() {
      account = null;
      chainId = null;
      provider = null;
      notify();
    },

    /**
     * Subscribe to {account, chainId, provider} changes. Returns unsubscribe.
     * @param {(state: object) => void} cb
     */
    subscribe(cb) {
      subscribers.add(cb);
      return () => subscribers.delete(cb);
    },
  };
}

// ===========================================================================
// WalletConnect v2 — REAL integration (no build step).
//
// We load @walletconnect/ethereum-provider straight from a CDN as an ES module
// at call time. SafeSwap is intentionally no-bundler, so a dynamic import() of a
// pre-bundled ESM build (esm.sh resolves the package's transitive deps for us)
// is the equivalent of a <script type="module"> tag — it works for the locally
// served app without npm/webpack. The provider it returns is EIP-1193, so it
// flows straight into createWallet().connect() — account, chainId, live
// accountsChanged/chainChanged events, and signIntent (eth_signTypedData_v4) all
// "just work" over WalletConnect with zero extra code.
//
// Alternative, if you prefer a literal <script> tag in index.html instead of the
// dynamic import below (e.g. CSP that disallows esm.sh): add
//   <script src="https://unpkg.com/@walletconnect/ethereum-provider@2/dist/index.umd.js"></script>
// which sets window.WalletConnectEthereumProvider; this module will use that
// global automatically if present (see loadEthereumProvider()).
// ===========================================================================

// Pinned, browser-ready ESM build. esm.sh bundles the transitive deps and
// serves a real ES module exporting { EthereumProvider }.
const WC_CDN_ESM =
  "https://esm.sh/@walletconnect/ethereum-provider@2.23.10";

// SafeSwap's supported EVM chains for the WC session (mainnet + the L2s shown in
// the swap UI). Solana isn't EIP-155, so it's intentionally omitted here.
//   Ethereum=1, Optimism=10, Polygon=137, Base=8453, Arbitrum One=42161
const WC_OPTIONAL_CHAINS = [1, 10, 137, 8453, 42161];

const WC_METADATA = {
  name: "SafeSwap",
  description: "Safety-first cross-chain swaps",
  // url should match the serving origin in production; locally this is fine.
  url: typeof location !== "undefined" ? location.origin : "https://safeswap.local",
  icons: ["https://avatars.githubusercontent.com/u/37784886"],
};

/**
 * Read the WalletConnect Cloud projectId from the page.
 *
 * TODO (owner, one-time): get a free projectId from
 *   https://cloud.walletconnect.com   (WalletConnect Cloud / Reown)
 * and expose it as `window.SAFESWAP_WC_PROJECT_ID` BEFORE this module loads
 * (e.g. an inline <script> in index.html), or set it at runtime from devtools.
 *
 * @param {Window} [win]
 * @returns {string} the projectId, or "" when unset.
 */
export function getWalletConnectProjectId(win) {
  const w = resolveWin(win);
  const id = w && w.SAFESWAP_WC_PROJECT_ID;
  return typeof id === "string" ? id.trim() : "";
}

/**
 * Non-throwing status for the connect UI. Lets the menu render the right label
 * ("Set a WalletConnect projectId" vs "WalletConnect") without a try/catch.
 *
 * @param {Window} [win]
 * @returns {{ available: boolean, label: string, reason: string }}
 */
export function walletConnectStatus(win) {
  const projectId = getWalletConnectProjectId(win);
  if (!projectId) {
    return {
      available: false,
      label: "Set a WalletConnect projectId",
      reason:
        "Set a WalletConnect projectId — get one free at " +
        "https://cloud.walletconnect.com and assign window.SAFESWAP_WC_PROJECT_ID.",
    };
  }
  return { available: true, label: "WalletConnect", reason: "" };
}

// Memoize the dynamically-imported EthereumProvider constructor.
let _ethereumProviderPromise = null;

/**
 * Load the EthereumProvider constructor: prefer a UMD global if a <script> tag
 * already provided one, otherwise dynamic-import the CDN ESM build.
 * @returns {Promise<Function>} the EthereumProvider class.
 */
function loadEthereumProvider() {
  // (a) UMD global path — if index.html added the <script src=…umd.js> tag.
  const g = resolveWin();
  if (g) {
    const fromGlobal =
      (g.WalletConnectEthereumProvider &&
        (g.WalletConnectEthereumProvider.EthereumProvider ||
          g.WalletConnectEthereumProvider)) ||
      g.EthereumProvider;
    if (typeof fromGlobal === "function" || (fromGlobal && fromGlobal.init)) {
      return Promise.resolve(fromGlobal);
    }
  }
  // (b) Dynamic ESM import from the CDN (default path, no build step).
  if (!_ethereumProviderPromise) {
    _ethereumProviderPromise = import(/* @vite-ignore */ WC_CDN_ESM)
      .then((mod) => {
        const EP = mod.EthereumProvider || (mod.default && mod.default.EthereumProvider) || mod.default;
        if (!EP || typeof EP.init !== "function") {
          throw new Error("Loaded WalletConnect module has no EthereumProvider.init");
        }
        return EP;
      })
      .catch((err) => {
        _ethereumProviderPromise = null; // allow a retry on next click
        throw new Error(
          "Failed to load WalletConnect from CDN (" + WC_CDN_ESM + "): " +
            (err && err.message ? err.message : err)
        );
      });
  }
  return _ethereumProviderPromise;
}

/**
 * Connect via WalletConnect v2 (real).
 *
 * Loads @walletconnect/ethereum-provider, initializes it with the page's
 * projectId, opens the QR / wallet-picker modal (showQrModal), waits for the
 * user to approve in their wallet, then hands the EIP-1193 provider to the
 * shared wallet handle's connect() — so the rest of the app (button label, live
 * events, signIntent) treats it exactly like an injected wallet.
 *
 * Called with no args by index.html. If the projectId is unset it REJECTS with
 * an actionable message (it never throws synchronously), so the UI can show
 * "Set a WalletConnect projectId" and fall back to injected wallets.
 *
 * @param {{ wallet?: object, projectId?: string, win?: Window }} [opts]
 * @returns {Promise<{account: string, chainId: string, provider: object}>}
 */
export async function connectWalletConnect(opts = {}) {
  const win = opts.win;
  const handle = opts.wallet || wallet; // default: the shared module handle
  const projectId = opts.projectId || getWalletConnectProjectId(win);

  if (!projectId) {
    // Actionable, non-throwing-to-caller: a rejected promise the UI can catch.
    throw new Error(
      "Set a WalletConnect projectId — get one free at " +
        "https://cloud.walletconnect.com (Reown) and assign it to " +
        "window.SAFESWAP_WC_PROJECT_ID before loading wallet.js."
    );
  }

  const EthereumProvider = await loadEthereumProvider();

  const wcProvider = await EthereumProvider.init({
    projectId,
    metadata: WC_METADATA,
    // Pre-2.x asked for `chains`; v2 prefers optionalChains so the wallet can
    // approve any subset it supports without the session failing outright.
    optionalChains: WC_OPTIONAL_CHAINS,
    optionalMethods: ["eth_sendTransaction", "personal_sign", "eth_signTypedData_v4"],
    optionalEvents: ["chainChanged", "accountsChanged", "disconnect"],
    showQrModal: true, // renders the pairing QR / wallet picker for the user
  });

  // Opens the modal and resolves once the wallet approves the session. The
  // returned provider is EIP-1193, so connect() does eth_requestAccounts +
  // eth_chainId and wires the live-event listeners for us.
  await wcProvider.connect();
  return handle.connect(wcProvider);
}

// A shared default handle. index.html attaches this to window.SafeSwapWallet so
// the (separate) swap flow can read getAccount() when building its POST body.
export const wallet = createWallet();
export default wallet;
