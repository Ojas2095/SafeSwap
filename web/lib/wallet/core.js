// SafeSwap wallet CORE — the trusted, key-bearing heart of the kcolbchain
// wallet. No build step, no framework. A plain ES module that runs unchanged in
// the browser (esm.sh import-map for the bare specifiers) and in Node (resolved
// from web/node_modules).
//
// DOCTRINE
//   - Security-first, MINIMAL deps, MIT, vanilla ES modules.
//   - The dep-free parts (keystore over Web Crypto, the adapter registry) are
//     hand-written and ALWAYS available. The HD/seed parts lean on the audited
//     @scure libraries and are imported lazily + skip-guarded, so the module is
//     usable (and its tests pass) with OR without `npm i`.
//
// TRUSTED / UNTRUSTED PARTITION (Taho-style)
//   Private keys, seeds, and mnemonics live ONLY inside a Wallet instance held
//   by this module. The UI never receives raw key material. Instead it asks the
//   core to *do* things with the key:
//       wallet.getAddress(chain)          -> public address (safe to show)
//       wallet.signTransaction(chain, tx) -> a signature/serialized tx
//       wallet.signMessage(chain, msg)    -> a signature
//   The signing API delegates to a registered ChainAdapter (evm, solana, …).
//   The keystore (encrypt/decrypt) is the only path key material crosses, and
//   only ever in AES-GCM-encrypted, password-stretched form.
//
// WHAT THIS FILE OWNS
//   - BIP-39 mnemonic generation + BIP-32 HD derivation (via @scure, guarded).
//   - An AES-GCM encrypted keystore (Web Crypto: PBKDF2 key-stretch + AES-GCM).
//   - A ChainAdapter registry: register(name, adapter) / get(name) / list().
//   - The Wallet object that fuses the three behind the signing API.
//
// -------------------------------------------------------------------------
// MANUAL / NODE TEST
//   node web/lib/wallet/core.test.mjs
//   The keystore + registry + flavours-shape checks always run. The BIP-39/32
//   vector check runs only when @scure/bip39 + @scure/bip32 resolve (after
//   `npm --prefix web i`), and SKIPS GRACEFULLY otherwise.
// -------------------------------------------------------------------------

"use strict";

// ---------------------------------------------------------------------------
// Web Crypto handle. Browser: window.crypto. Node 19+: globalThis.crypto. We
// resolve once and fail loudly only when a crypto operation is actually used,
// so importing the module never throws in an exotic context.
// ---------------------------------------------------------------------------
function getSubtle() {
  const c = (typeof globalThis !== "undefined" && globalThis.crypto) || null;
  if (!c || !c.subtle) {
    throw new Error(
      "Web Crypto (globalThis.crypto.subtle) is unavailable in this runtime"
    );
  }
  return c.subtle;
}
function getRandomValues(arr) {
  const c = (typeof globalThis !== "undefined" && globalThis.crypto) || null;
  if (!c || typeof c.getRandomValues !== "function") {
    throw new Error("Web Crypto getRandomValues is unavailable");
  }
  return c.getRandomValues(arr);
}

// ---------------------------------------------------------------------------
// Tiny byte/hex/base64 helpers (dep-free). The keystore serializes to base64
// so it survives JSON + localStorage round-trips.
// ---------------------------------------------------------------------------
const enc = new TextEncoder();
const dec = new TextDecoder();

/** Uint8Array -> base64 string (browser + Node). */
function bytesToB64(bytes) {
  if (typeof btoa === "function") {
    let bin = "";
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }
  // Node fallback.
  return Buffer.from(bytes).toString("base64");
}

/** base64 string -> Uint8Array (browser + Node). */
function b64ToBytes(b64) {
  if (typeof atob === "function") {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  return new Uint8Array(Buffer.from(b64, "base64"));
}

// Keystore format version. A bump is a clean break, not a silent migration.
const KEYSTORE_VERSION = 1;

// PBKDF2 cost. 600k SHA-256 iterations is the current OWASP guidance for
// PBKDF2-HMAC-SHA256; tunable via opts but defaulted high for safety.
const PBKDF2_ITERATIONS = 600000;
const PBKDF2_HASH = "SHA-256";
const AES_KEY_BITS = 256;
const SALT_BYTES = 16;
const IV_BYTES = 12; // 96-bit nonce, the AES-GCM recommended size.

/**
 * Derive an AES-GCM CryptoKey from a password using PBKDF2. The salt makes the
 * stretch unique per keystore; the iteration count makes brute force expensive.
 *
 * @param {string} password user passphrase (never stored).
 * @param {Uint8Array} salt random per-keystore salt.
 * @param {number} iterations PBKDF2 iteration count.
 * @returns {Promise<CryptoKey>} a non-extractable AES-GCM key.
 */
async function deriveAesKey(password, salt, iterations) {
  const subtle = getSubtle();
  const baseKey = await subtle.importKey(
    "raw",
    enc.encode(password),
    { name: "PBKDF2" },
    false,
    ["deriveKey"]
  );
  return subtle.deriveKey(
    { name: "PBKDF2", salt, iterations, hash: PBKDF2_HASH },
    baseKey,
    { name: "AES-GCM", length: AES_KEY_BITS },
    false, // non-extractable: the raw AES key never leaves Web Crypto.
    ["encrypt", "decrypt"]
  );
}

/**
 * Encrypt a secret string under a password into a self-describing keystore
 * object. The output carries everything decrypt needs EXCEPT the password:
 * the salt, IV, iteration count, and the ciphertext (all base64).
 *
 * @param {string} secret the plaintext to protect (e.g. a mnemonic or pk hex).
 * @param {string} password the user passphrase.
 * @param {{iterations?: number}} [opts]
 * @returns {Promise<object>} a JSON-serializable keystore.
 */
export async function encryptKeystore(secret, password, opts = {}) {
  if (typeof secret !== "string" || secret.length === 0) {
    throw new Error("encryptKeystore requires a non-empty secret string");
  }
  if (typeof password !== "string" || password.length === 0) {
    throw new Error("encryptKeystore requires a non-empty password");
  }
  const iterations = opts.iterations || PBKDF2_ITERATIONS;
  const salt = getRandomValues(new Uint8Array(SALT_BYTES));
  const iv = getRandomValues(new Uint8Array(IV_BYTES));
  const key = await deriveAesKey(password, salt, iterations);
  const subtle = getSubtle();
  const ct = new Uint8Array(
    await subtle.encrypt({ name: "AES-GCM", iv }, key, enc.encode(secret))
  );
  return {
    version: KEYSTORE_VERSION,
    cipher: "AES-GCM",
    kdf: "PBKDF2",
    hash: PBKDF2_HASH,
    iterations,
    salt: bytesToB64(salt),
    iv: bytesToB64(iv),
    ciphertext: bytesToB64(ct),
  };
}

/**
 * Decrypt a keystore produced by encryptKeystore, given the password. A wrong
 * password (or any tampering) makes AES-GCM authentication fail and we throw
 * a generic error — we never leak whether the password or the data was wrong.
 *
 * @param {object} keystore the object from encryptKeystore.
 * @param {string} password the user passphrase.
 * @returns {Promise<string>} the recovered plaintext secret.
 */
export async function decryptKeystore(keystore, password) {
  if (!keystore || typeof keystore !== "object") {
    throw new Error("decryptKeystore requires a keystore object");
  }
  if (keystore.version !== KEYSTORE_VERSION) {
    throw new Error("Unsupported keystore version: " + keystore.version);
  }
  if (typeof password !== "string" || password.length === 0) {
    throw new Error("decryptKeystore requires a non-empty password");
  }
  const salt = b64ToBytes(keystore.salt);
  const iv = b64ToBytes(keystore.iv);
  const ct = b64ToBytes(keystore.ciphertext);
  const iterations = keystore.iterations || PBKDF2_ITERATIONS;
  const key = await deriveAesKey(password, salt, iterations);
  const subtle = getSubtle();
  let plain;
  try {
    plain = await subtle.decrypt({ name: "AES-GCM", iv }, key, ct);
  } catch (_) {
    // Wrong password or corrupted/tampered ciphertext — indistinguishable, by
    // design. Do not reveal which.
    throw new Error("Decryption failed: wrong password or corrupted keystore");
  }
  return dec.decode(plain);
}

// ---------------------------------------------------------------------------
// ChainAdapter REGISTRY
//
// An adapter is the per-chain plug-in that knows how to turn a derived private
// key into an address and how to sign for that chain. The core stays generic:
// it derives the key (BIP-32 for secp256k1 chains, slip-style for ed25519) and
// hands it to the adapter behind the signing API. The evm + solana adapters
// register themselves here.
//
// Adapter shape (duck-typed; only `name` is required up front):
//   {
//     name: "evm" | "solana" | …,
//     curve?: "secp256k1" | "ed25519",
//     derivationPath?: (index) => string,   // BIP-32/44 path for this chain
//     getAddress(privateKeyBytes): string,  // public, safe to display
//     signTransaction(privateKeyBytes, tx): Promise<any>|any,
//     signMessage?(privateKeyBytes, msg): Promise<any>|any,
//   }
// ---------------------------------------------------------------------------
export function createRegistry() {
  const adapters = new Map();
  return {
    /**
     * Register a ChainAdapter under a name. Re-registering the same name
     * replaces it (intentional: lets the app swap an adapter at boot).
     * @param {string} name
     * @param {object} adapter must be an object with a matching `name`-able shape.
     * @returns {object} the registered adapter.
     */
    register(name, adapter) {
      if (typeof name !== "string" || !name) {
        throw new Error("register requires a non-empty adapter name");
      }
      if (!adapter || typeof adapter !== "object") {
        throw new Error("register requires an adapter object");
      }
      adapters.set(name, adapter);
      return adapter;
    },
    /**
     * Look up an adapter by name.
     * @param {string} name
     * @returns {object|undefined}
     */
    get(name) {
      return adapters.get(name);
    },
    /**
     * @returns {string[]} the registered adapter names (insertion order).
     */
    list() {
      return Array.from(adapters.keys());
    },
    /** Drop an adapter (mainly for tests). @param {string} name */
    unregister(name) {
      return adapters.delete(name);
    },
  };
}

// The process-wide registry the evm/solana adapters attach to. Exported so the
// app shares one registry; createRegistry() above exists for isolated tests.
export const registry = createRegistry();

// ---------------------------------------------------------------------------
// BIP-39 / BIP-32 — lazy + skip-guarded.
//
// We import the audited @scure libraries with BARE specifiers. In the browser
// the shell agent's import-map points these at esm.sh; in Node they resolve
// from web/node_modules. If neither is present, loadHd() returns null and the
// HD features (generateMnemonic/mnemonicToSeed/derive) throw a clear, catchable
// error — the keystore + registry remain fully functional.
// ---------------------------------------------------------------------------
let _hdLibs = undefined; // undefined = not tried; null = unavailable.

/**
 * Try to load @scure/bip39 + its English wordlist + @scure/bip32. Memoized.
 * @returns {Promise<{bip39:object, wordlist:string[], HDKey:Function}|null>}
 */
export async function loadHd() {
  if (_hdLibs !== undefined) return _hdLibs;
  try {
    const [bip39, wordlistMod, bip32] = await Promise.all([
      import("@scure/bip39"),
      import("@scure/bip39/wordlists/english"),
      import("@scure/bip32"),
    ]);
    _hdLibs = {
      bip39,
      wordlist: wordlistMod.wordlist,
      HDKey: bip32.HDKey,
    };
  } catch (_) {
    _hdLibs = null; // not installed — features skip gracefully.
  }
  return _hdLibs;
}

/** @returns {Promise<boolean>} whether the HD (@scure) libs are available. */
export async function isHdAvailable() {
  return (await loadHd()) !== null;
}

function requireHd(hd) {
  if (!hd) {
    throw new Error(
      "HD wallet features require @scure/bip39 + @scure/bip32 " +
        "(run `npm --prefix web i`); keystore + registry work without them"
    );
  }
}

/**
 * Generate a fresh BIP-39 mnemonic.
 * @param {number} [strength=128] entropy bits: 128 -> 12 words, 256 -> 24.
 * @returns {Promise<string>} the space-separated mnemonic phrase.
 */
export async function generateMnemonic(strength = 128) {
  const hd = await loadHd();
  requireHd(hd);
  return hd.bip39.generateMnemonic(hd.wordlist, strength);
}

/**
 * Validate a BIP-39 mnemonic against the English wordlist + checksum.
 * @param {string} mnemonic
 * @returns {Promise<boolean>}
 */
export async function validateMnemonic(mnemonic) {
  const hd = await loadHd();
  requireHd(hd);
  return hd.bip39.validateMnemonic(mnemonic, hd.wordlist);
}

/**
 * BIP-39 mnemonic -> 64-byte seed (PBKDF2-HMAC-SHA512 per the spec, inside
 * @scure/bip39). The optional passphrase is the BIP-39 "25th word".
 * @param {string} mnemonic
 * @param {string} [passphrase=""]
 * @returns {Promise<Uint8Array>} the 64-byte seed.
 */
export async function mnemonicToSeed(mnemonic, passphrase = "") {
  const hd = await loadHd();
  requireHd(hd);
  return hd.bip39.mnemonicToSeed(mnemonic, passphrase);
}

/**
 * Derive a BIP-32 child key from a seed at a derivation path. Returns the raw
 * 32-byte private key (secp256k1). This is TRUSTED material — callers in the
 * core feed it straight to an adapter; the UI never receives it.
 *
 * @param {Uint8Array} seed a BIP-39 seed (from mnemonicToSeed).
 * @param {string} path e.g. "m/44'/60'/0'/0/0" (EVM) or "m/44'/501'/0'/0'".
 * @returns {Promise<{privateKey: Uint8Array, publicKey: Uint8Array, path: string}>}
 */
export async function deriveFromSeed(seed, path) {
  const hd = await loadHd();
  requireHd(hd);
  const master = hd.HDKey.fromMasterSeed(seed);
  const child = master.derive(path);
  if (!child.privateKey) {
    throw new Error("Derivation produced no private key for path " + path);
  }
  return { privateKey: child.privateKey, publicKey: child.publicKey, path };
}

// ---------------------------------------------------------------------------
// Wallet — the trusted core object.
//
// It holds the seed in a closure (never exposed) and exposes only a signing
// API to the rest of the app. Construct one from a mnemonic via fromMnemonic();
// persist/restore it via toKeystore()/fromKeystore() (AES-GCM-encrypted).
// ---------------------------------------------------------------------------

/**
 * Create a Wallet bound to a registry of chain adapters.
 *
 * @param {object} args
 * @param {Uint8Array} args.seed       BIP-39 seed (stays in this closure).
 * @param {string} [args.mnemonic]     kept only for re-encryption via toKeystore.
 * @param {object} [args.adapterRegistry=registry] the ChainAdapter registry.
 * @returns {object} the Wallet signing API (no raw-key getters).
 */
function makeWallet({ seed, mnemonic, adapterRegistry = registry }) {
  // `seed` and `mnemonic` are captured here and never returned. Every public
  // method derives a key for the moment it is needed and hands it to an adapter.
  async function deriveForChain(chainName, index = 0) {
    const adapter = adapterRegistry.get(chainName);
    if (!adapter) {
      throw new Error("No ChainAdapter registered for chain: " + chainName);
    }
    const path =
      typeof adapter.derivationPath === "function"
        ? adapter.derivationPath(index)
        : defaultPathFor(chainName, index);
    const { privateKey, publicKey } = await deriveFromSeed(seed, path);
    return { adapter, privateKey, publicKey, path };
  }

  return {
    /** @returns {string[]} chains this wallet can act on (registered adapters). */
    supportedChains() {
      return adapterRegistry.list();
    },

    /**
     * Public address for a chain (SAFE to display). Derives a key internally,
     * asks the adapter to turn it into an address, and returns only that.
     * @param {string} chainName e.g. "evm" | "solana".
     * @param {number} [index=0] account index.
     * @returns {Promise<string>}
     */
    async getAddress(chainName, index = 0) {
      const { adapter, privateKey, publicKey } = await deriveForChain(
        chainName,
        index
      );
      if (typeof adapter.getAddress !== "function") {
        throw new Error("Adapter '" + chainName + "' has no getAddress()");
      }
      return adapter.getAddress(privateKey, publicKey);
    },

    /**
     * Sign a transaction for a chain. The raw key exists only for the duration
     * of this call, inside the closure; the caller gets the adapter's output.
     * @param {string} chainName
     * @param {object} tx the chain-specific unsigned transaction.
     * @param {number} [index=0]
     * @returns {Promise<any>} the signed/serialized transaction.
     */
    async signTransaction(chainName, tx, index = 0) {
      const { adapter, privateKey, publicKey } = await deriveForChain(
        chainName,
        index
      );
      if (typeof adapter.signTransaction !== "function") {
        throw new Error("Adapter '" + chainName + "' has no signTransaction()");
      }
      return adapter.signTransaction(privateKey, tx, publicKey);
    },

    /**
     * Sign an arbitrary message for a chain (if the adapter supports it).
     * @param {string} chainName
     * @param {string|Uint8Array} message
     * @param {number} [index=0]
     * @returns {Promise<any>}
     */
    async signMessage(chainName, message, index = 0) {
      const { adapter, privateKey, publicKey } = await deriveForChain(
        chainName,
        index
      );
      if (typeof adapter.signMessage !== "function") {
        throw new Error("Adapter '" + chainName + "' has no signMessage()");
      }
      return adapter.signMessage(privateKey, message, publicKey);
    },

    /**
     * Encrypt this wallet's mnemonic into a keystore. Requires the wallet to
     * have been created with its mnemonic (fromMnemonic does; fromSeed does not).
     * @param {string} password
     * @returns {Promise<object>} an AES-GCM keystore (see encryptKeystore).
     */
    async toKeystore(password) {
      if (!mnemonic) {
        throw new Error(
          "toKeystore needs the mnemonic; this wallet was built from a raw seed"
        );
      }
      return encryptKeystore(mnemonic, password);
    },
  };
}

/**
 * Default BIP-44 path per chain when an adapter does not provide one.
 *   evm    -> m/44'/60'/0'/0/{index}
 *   solana -> m/44'/501'/{index}'/0'   (SLIP-0010 ed25519, hardened)
 * @param {string} chainName
 * @param {number} index
 * @returns {string}
 */
function defaultPathFor(chainName, index) {
  if (chainName === "solana") return `m/44'/501'/${index}'/0'`;
  // default to the EVM coin type.
  return `m/44'/60'/0'/0/${index}`;
}

/**
 * Build a Wallet from a BIP-39 mnemonic. Skip-guarded: throws a clear error if
 * the @scure libs are not installed.
 *
 * @param {string} mnemonic a valid BIP-39 phrase.
 * @param {object} [opts]
 * @param {string} [opts.passphrase=""] BIP-39 passphrase ("25th word").
 * @param {object} [opts.adapterRegistry=registry]
 * @returns {Promise<object>} a Wallet.
 */
export async function fromMnemonic(mnemonic, opts = {}) {
  const hd = await loadHd();
  requireHd(hd);
  if (!hd.bip39.validateMnemonic(mnemonic, hd.wordlist)) {
    throw new Error("Invalid BIP-39 mnemonic");
  }
  const seed = await hd.bip39.mnemonicToSeed(mnemonic, opts.passphrase || "");
  return makeWallet({
    seed,
    mnemonic,
    adapterRegistry: opts.adapterRegistry || registry,
  });
}

/**
 * Build a Wallet from a raw BIP-39 seed (no mnemonic retained -> toKeystore()
 * will refuse). Useful when a seed is restored from elsewhere.
 *
 * @param {Uint8Array} seed 64-byte BIP-39 seed.
 * @param {object} [opts]
 * @param {object} [opts.adapterRegistry=registry]
 * @returns {object} a Wallet.
 */
export function fromSeed(seed, opts = {}) {
  if (!(seed instanceof Uint8Array) || seed.length < 16) {
    throw new Error("fromSeed requires a Uint8Array seed");
  }
  return makeWallet({
    seed,
    mnemonic: undefined,
    adapterRegistry: opts.adapterRegistry || registry,
  });
}

/**
 * Decrypt a keystore (AES-GCM) and rebuild the Wallet from the mnemonic inside.
 * This is the ONLY path that turns stored ciphertext back into a live wallet,
 * and it needs both the password (for AES-GCM) and the @scure libs (for HD).
 *
 * @param {object} keystore from wallet.toKeystore() / encryptKeystore().
 * @param {string} password
 * @param {object} [opts] forwarded to fromMnemonic (passphrase, registry).
 * @returns {Promise<object>} a Wallet.
 */
export async function fromKeystore(keystore, password, opts = {}) {
  const mnemonic = await decryptKeystore(keystore, password);
  return fromMnemonic(mnemonic, opts);
}

// Convenience grouped export — lets the UI import a single trusted surface.
export const WalletCore = {
  // keystore (always available, Web Crypto)
  encryptKeystore,
  decryptKeystore,
  // HD (skip-guarded)
  generateMnemonic,
  validateMnemonic,
  mnemonicToSeed,
  deriveFromSeed,
  isHdAvailable,
  loadHd,
  // wallet factories
  fromMnemonic,
  fromSeed,
  fromKeystore,
  // adapter registry
  registry,
  createRegistry,
};

export default WalletCore;
