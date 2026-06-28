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
// There is also a documented WalletConnect v2 *placeholder* (connectWalletConnect)
// so the connect surface is uniform; wiring a real relay is a TODO (see below).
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
// Automated (Node, headless) test lives in the module's test harness
// (wallet.test.mjs): stubs `window` + a mock EIP-1193 provider and exercises
// discoverProviders / connect / signIntent / the WalletConnect stub.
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

/**
 * WalletConnect v2 — PLACEHOLDER (documented stub).
 *
 * WalletConnect needs a relay + a projectId from https://cloud.walletconnect.com
 * and the @walletconnect/ethereum-provider package. We can't pull that in without
 * a build step / CDN, and SafeSwap is intentionally no-bundler. The intended flow,
 * for whoever wires it:
 *
 *   import { EthereumProvider } from "@walletconnect/ethereum-provider";
 *   const wcProvider = await EthereumProvider.init({
 *     projectId: "<TODO: your WalletConnect Cloud projectId>",
 *     chains: [1],                       // TODO: SafeSwap's supported chain ids
 *     showQrModal: true,                 // renders the pairing QR for mobile wallets
 *     // relayUrl: "wss://relay.walletconnect.com",  // TODO: default relay
 *   });
 *   await wcProvider.connect();          // user scans the QR
 *   return wallet.connect(wcProvider);   // wcProvider is EIP-1193 — reuse connect()
 *
 * Until that lands, calling this throws a clear, actionable error so the UI can
 * fall back to injected (EIP-6963) wallets.
 *
 * @returns {Promise<never>}
 */
export function connectWalletConnect(/* { wallet, projectId } = {} */) {
  return Promise.reject(
    new Error(
      "WalletConnect v2 is not implemented yet — TODO: add a projectId + relay " +
        "(see connectWalletConnect in wallet.js). Use an injected wallet for now."
    )
  );
}

// A shared default handle. index.html attaches this to window.SafeSwapWallet so
// the (separate) swap flow can read getAccount() when building its POST body.
export const wallet = createWallet();
export default wallet;
