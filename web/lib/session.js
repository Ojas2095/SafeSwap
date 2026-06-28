// SafeSwap session — Sign-In With Ethereum (SIWE / EIP-4361). No build step.
//
// A plain ES module (no bundler, no dependencies). It proves wallet ownership
// the standard, off-chain way: build an EIP-4361 message, ask the connected
// wallet to `personal_sign` it, then remember that signed session in memory and
// in localStorage so a reload stays signed in.
//
// What this module is, and is NOT:
//   - It IS the client half of SIWE: it crafts a spec-shaped message, gets it
//     signed, and persists {address, chainId, message, signature, issuedAt}.
//   - It is NOT a server verifier. Real auth verifies the signature server-side
//     (recover the signer from message+signature, check the nonce/domain). The
//     SafeSwap stdlib backend can do that later; this module deliberately keeps
//     a verify() seam (see notes on session.getSession().signature) but does
//     not pretend a client-only check is secure.
//
// Contract (owned by this file):
//   export const session = {
//     async signIn({address, provider, chainId?, domain?, uri?, statement?}),
//     signOut(),
//     isAuthed(): boolean,
//     getAccount(): string|null,
//     getSession(): object|null,
//   }
//
// -------------------------------------------------------------------------
// MANUAL TEST (browser):
//   1. `python3 run.py` and open http://localhost:8000
//   2. Connect a wallet (header button) so window.SafeSwapWallet has a provider.
//   3. In devtools:
//        import("./lib/session.js").then(async ({session}) => {
//          const w = window.SafeSwapWallet;
//          await session.signIn({ address: w.getAccount(), provider: w.getProvider(),
//                                  chainId: parseInt(w.getChainId(), 16) });
//          console.log(session.isAuthed(), session.getAccount(), session.getSession());
//        });
//      The wallet pops a "Sign-in" personal_sign request showing the EIP-4361
//      text. Approve it -> isAuthed() === true, getAccount() === your address.
//   4. Reload the page; `session.isAuthed()` is still true (loaded from
//      localStorage). `session.signOut()` -> isAuthed() false and the stored
//      session is cleared.
//
// Automated (Node, headless) test lives in session.test.mjs:
//   node web/lib/session.test.mjs
//   It injects a fake localStorage + a fake provider that returns a signature,
//   and checks: SIWE message has all required EIP-4361 fields; a *fresh* nonce
//   each call; signIn -> isAuthed/getAccount; persist + reload; signOut clears.
// -------------------------------------------------------------------------

"use strict";

// localStorage key for the persisted session. Versioned so a format change is
// a clean break rather than a parse error on old data.
const STORAGE_KEY = "safeswap.session.v1";

// EIP-4361 message version. The spec's current version is "1".
const SIWE_VERSION = "1";

/**
 * Resolve a storage-like object. In a browser this is window.localStorage; the
 * test harness injects a fake. Falls back to an in-memory shim so the module
 * never throws in a non-DOM context (e.g. SSR, Node import) — the session just
 * won't persist across processes, which is correct.
 *
 * @param {Storage} [store] storage-like {getItem,setItem,removeItem}.
 * @returns {{getItem:Function,setItem:Function,removeItem:Function}}
 */
function resolveStore(store) {
  if (store && typeof store.getItem === "function") return store;
  if (typeof localStorage !== "undefined") return localStorage;
  // In-memory fallback — present the same API so callers never branch.
  const mem = new Map();
  return {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => void mem.set(k, String(v)),
    removeItem: (k) => void mem.delete(k),
  };
}

/**
 * Resolve the serving origin for the SIWE `domain` + `uri` fields. In a browser
 * this comes from window.location; tests/non-DOM contexts get a sane default.
 *
 * @returns {{domain: string, uri: string}}
 */
function resolveOrigin() {
  if (typeof location !== "undefined" && location && location.host) {
    return { domain: location.host, uri: location.origin };
  }
  return { domain: "safeswap.local", uri: "https://safeswap.local" };
}

/**
 * Generate a fresh, random alphanumeric nonce (EIP-4361 requires >= 8 chars).
 * Uses crypto.getRandomValues when available (browser + Node 19+ globalThis),
 * with a Math.random fallback so it never throws.
 *
 * @param {number} [len=17] number of characters.
 * @returns {string} a random [A-Za-z0-9] nonce.
 */
export function generateNonce(len = 17) {
  const alphabet =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const n = Math.max(8, len | 0);
  const out = new Array(n);
  const cryptoObj =
    (typeof globalThis !== "undefined" && globalThis.crypto) || null;
  if (cryptoObj && typeof cryptoObj.getRandomValues === "function") {
    const bytes = new Uint8Array(n);
    cryptoObj.getRandomValues(bytes);
    for (let i = 0; i < n; i++) out[i] = alphabet[bytes[i] % alphabet.length];
  } else {
    for (let i = 0; i < n; i++) {
      out[i] = alphabet[Math.floor(Math.random() * alphabet.length)];
    }
  }
  return out.join("");
}

/**
 * Build an EIP-4361 (SIWE) message string from its fields.
 *
 * The format is positional and whitespace-sensitive per the spec:
 *   {domain} wants you to sign in with your Ethereum account:
 *   {address}
 *
 *   {statement}
 *
 *   URI: {uri}
 *   Version: {version}
 *   Chain ID: {chainId}
 *   Nonce: {nonce}
 *   Issued At: {issuedAt}
 *
 * @param {object} f
 * @param {string} f.domain        RFC 4501 dnsauthority requesting the signing.
 * @param {string} f.address       EIP-55 (or plain) 0x address.
 * @param {string} f.statement     human-readable assertion the user agrees to.
 * @param {string} f.uri           full URI the signing is bound to.
 * @param {string} f.version       EIP-4361 version (currently "1").
 * @param {number|string} f.chainId EIP-155 chain id.
 * @param {string} f.nonce         random nonce, >= 8 alphanumeric chars.
 * @param {string} f.issuedAt      ISO-8601 datetime.
 * @returns {string} the canonical SIWE message.
 */
export function buildSiweMessage(f) {
  const header =
    `${f.domain} wants you to sign in with your Ethereum account:`;
  const body = [
    header,
    f.address,
    "",
    f.statement,
    "",
    `URI: ${f.uri}`,
    `Version: ${f.version}`,
    `Chain ID: ${f.chainId}`,
    `Nonce: ${f.nonce}`,
    `Issued At: ${f.issuedAt}`,
  ];
  return body.join("\n");
}

/**
 * Convert a UTF-8 string to a 0x-prefixed hex string, as personal_sign expects
 * for its message argument. Some wallets accept the raw string too, but hex is
 * the unambiguous, widely-supported form.
 *
 * @param {string} str
 * @returns {string} 0x-prefixed lowercase hex.
 */
export function utf8ToHex(str) {
  let bytes;
  if (typeof TextEncoder !== "undefined") {
    bytes = new TextEncoder().encode(str);
  } else {
    // Minimal fallback: encode code units (sufficient for ASCII SIWE text).
    bytes = [];
    for (let i = 0; i < str.length; i++) bytes.push(str.charCodeAt(i) & 0xff);
  }
  let hex = "0x";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

/**
 * Create an isolated session handle. The module exports a shared default
 * (`session`) below; this factory exists so tests can inject a fake storage
 * without touching global state.
 *
 * @param {{store?: Storage}} [opts]
 * @returns {object} the session API (signIn/signOut/isAuthed/getAccount/getSession).
 */
export function createSession(opts = {}) {
  const store = resolveStore(opts.store);
  // In-memory mirror of the persisted session. `null` means signed out.
  let current = null;

  /** Read the persisted session into memory (idempotent). */
  function load() {
    if (current) return current;
    let raw = null;
    try {
      raw = store.getItem(STORAGE_KEY);
    } catch (_) {
      /* storage may throw in private mode — treat as signed out */
    }
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.address === "string") {
        current = parsed;
        return current;
      }
    } catch (_) {
      /* corrupt entry — drop it */
    }
    return null;
  }

  /** Persist the in-memory session (best-effort). */
  function persist() {
    try {
      if (current) store.setItem(STORAGE_KEY, JSON.stringify(current));
      else store.removeItem(STORAGE_KEY);
    } catch (_) {
      /* never let storage failure break sign-in */
    }
  }

  // Eagerly hydrate from storage so isAuthed() is correct right after import.
  load();

  return {
    /**
     * Sign in via SIWE. Builds an EIP-4361 message, asks the provider to
     * `personal_sign` it, and on success stores the session.
     *
     * @param {object} args
     * @param {string} args.address   the connected 0x account to sign in.
     * @param {object} args.provider  an EIP-1193 provider (provider.request).
     * @param {number|string} [args.chainId=1] EIP-155 chain id for the message.
     * @param {string} [args.domain]   override the SIWE domain (defaults to host).
     * @param {string} [args.uri]      override the SIWE uri (defaults to origin).
     * @param {string} [args.statement] override the human-readable statement.
     * @returns {Promise<object>} the stored session object.
     */
    async signIn({ address, provider, chainId, domain, uri, statement } = {}) {
      if (!address || typeof address !== "string") {
        throw new Error("signIn requires an address");
      }
      if (!provider || typeof provider.request !== "function") {
        throw new Error("signIn requires an EIP-1193 provider");
      }

      const origin = resolveOrigin();
      const nonce = generateNonce();
      const issuedAt = new Date().toISOString();
      const resolvedChainId =
        chainId === undefined || chainId === null ? 1 : chainId;
      const resolvedStatement =
        statement ||
        "Sign in to SafeSwap. This request will not trigger a blockchain " +
          "transaction or cost any gas.";

      const message = buildSiweMessage({
        domain: domain || origin.domain,
        address,
        statement: resolvedStatement,
        uri: uri || origin.uri,
        version: SIWE_VERSION,
        chainId: resolvedChainId,
        nonce,
        issuedAt,
      });

      // personal_sign params order is [message, address]. We send the message
      // as hex (the unambiguous, widely-supported encoding).
      const signature = await provider.request({
        method: "personal_sign",
        params: [utf8ToHex(message), address],
      });

      if (!signature || typeof signature !== "string") {
        throw new Error("Wallet returned no signature");
      }

      current = {
        address,
        chainId: resolvedChainId,
        domain: domain || origin.domain,
        uri: uri || origin.uri,
        nonce,
        issuedAt,
        message,
        signature,
        version: SIWE_VERSION,
      };
      persist();
      return current;
    },

    /** Sign out: clear the in-memory + persisted session. */
    signOut() {
      current = null;
      persist();
    },

    /** @returns {boolean} whether a session is currently held. */
    isAuthed() {
      return Boolean(load());
    },

    /** @returns {string|null} the signed-in address, or null. */
    getAccount() {
      const s = load();
      return s ? s.address : null;
    },

    /**
     * @returns {object|null} a *copy* of the session object, or null. The copy
     * keeps callers from mutating internal state.
     */
    getSession() {
      const s = load();
      return s ? { ...s } : null;
    },
  };
}

// Shared default session used by the app (index.html attaches it to the UI).
// Uses the real localStorage in the browser; the in-memory fallback elsewhere.
export const session = createSession();

export default session;
