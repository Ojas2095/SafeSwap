// SafeSwap wallet CHAIN REGISTRY — the per-network metadata table.
//
// The trusted core (core.js) owns key material and a name-keyed ChainAdapter
// registry. An *adapter* knows HOW to turn a key into an address and how to
// sign for a chain family (evm, solana, …). What an adapter does NOT carry is
// the per-NETWORK identity: chainId, native symbol/decimals, RPC URL, explorer.
//
// This module is that missing table. It is pure data + a thin builder:
//   - CHAINS:        a frozen registry of networks keyed by a stable id.
//   - getChain(id):  look one up.
//   - listChains():  enumerate them.
//   - chainAdapterFor(chain): build a core ChainAdapter for a chain entry,
//                    routing EVM-family chains through the existing evm.js so
//                    the address + EIP-1559 signing code is reused verbatim.
//   - registerChain(reg, chain): register that adapter into a core registry
//                    under the chain id, so wallet.getAddress(id) /
//                    wallet.signTransaction(id, tx) work.
//
// DOCTRINE: zero-framework, dep-free DATA + a builder that leans only on the
// already-audited evm.js. Adding a network is data, not new crypto. LUX Network
// is EVM-compatible (its C-Chain is an Avalanche-fork EVM), so it needs NO new
// signing code — only an entry here that points `family: "evm"` at evm.js and
// carries the LUX chainId so the EIP-1559 envelope binds to the right network.
//
// -------------------------------------------------------------------------
// NODE TEST: node web/lib/wallet/lux.test.mjs  (+ covered shape in core.test).
// -------------------------------------------------------------------------

"use strict";

import * as evm from "./evm.js";

// ---------------------------------------------------------------------------
// Chain family -> the core adapter `name` it derives/signs under. EVM-family
// networks (Ethereum, LUX C-Chain, any Avalanche-fork EVM) all share the same
// secp256k1 + keccak + EIP-1559 machinery, so they route through "evm".
// ---------------------------------------------------------------------------
export const FAMILY = Object.freeze({
  EVM: "evm",
  SOLANA: "solana",
});

// EVM BIP-44 derivation path. EVM-compatible chains (incl. LUX) deliberately
// share coin-type 60 so a single derived account spans every EVM network —
// the same address holds on Ethereum and on LUX, distinguished only by chainId
// at signing time. (LUX has its own SLIP-44 coin type, but EVM wallets, and
// thus EVM interop, standardize on 60 for the C-Chain.)
function evmPath(index = 0) {
  return `m/44'/60'/0'/0/${index}`;
}

/**
 * The chain registry. Keyed by a stable lowercase id the UI/core address by.
 * Each entry:
 *   {
 *     id, name, family, chainId, testnet,
 *     nativeCurrency: { name, symbol, decimals },
 *     rpcUrls: string[],          // first is the default; placeholders allowed
 *     blockExplorerUrls: string[]
 *   }
 *
 * LUX Network — its C-Chain is an Avalanche-fork EVM, fully EIP-1559 capable.
 *   mainnet chainId 96369, testnet chainId 96368, native LUX (18 decimals).
 * @type {Readonly<Record<string, object>>}
 */
export const CHAINS = Object.freeze({
  // ---- LUX Network (the chain this wallet now HOLDS) ----------------------
  lux: Object.freeze({
    id: "lux",
    name: "Lux Mainnet (C-Chain)",
    family: FAMILY.EVM,
    chainId: 96369,
    testnet: false,
    nativeCurrency: Object.freeze({ name: "Lux", symbol: "LUX", decimals: 18 }),
    // Placeholder RPC (Avalanche-style C-Chain path). Swap for an operated node.
    rpcUrls: Object.freeze(["https://api.lux.network/ext/bc/C/rpc"]),
    blockExplorerUrls: Object.freeze(["https://explore.lux.network"]),
  }),
  "lux-testnet": Object.freeze({
    id: "lux-testnet",
    name: "Lux Testnet (C-Chain)",
    family: FAMILY.EVM,
    chainId: 96368,
    testnet: true,
    nativeCurrency: Object.freeze({ name: "Lux", symbol: "LUX", decimals: 18 }),
    rpcUrls: Object.freeze(["https://api.lux-test.network/ext/bc/C/rpc"]),
    blockExplorerUrls: Object.freeze(["https://explore-test.lux.network"]),
  }),

  // ---- Ethereum mainnet (reference EVM network; same adapter as LUX) ------
  ethereum: Object.freeze({
    id: "ethereum",
    name: "Ethereum Mainnet",
    family: FAMILY.EVM,
    chainId: 1,
    testnet: false,
    nativeCurrency: Object.freeze({ name: "Ether", symbol: "ETH", decimals: 18 }),
    rpcUrls: Object.freeze(["https://eth.llamarpc.com"]),
    blockExplorerUrls: Object.freeze(["https://etherscan.io"]),
  }),
});

/**
 * Look up a chain entry by id.
 * @param {string} id e.g. "lux" | "lux-testnet" | "ethereum".
 * @returns {object|undefined}
 */
export function getChain(id) {
  return CHAINS[id];
}

/** @returns {object[]} all chain entries (insertion order). */
export function listChains() {
  return Object.values(CHAINS);
}

/** @returns {object[]} chain entries in a given family ("evm" | "solana"). */
export function chainsByFamily(family) {
  return listChains().filter((c) => c.family === family);
}

/**
 * Build a core ChainAdapter for a chain entry. For EVM-family chains this wraps
 * the existing evm.js so the SAME audited address-derivation and EIP-1559
 * signing run for LUX as for Ethereum — the only per-network difference is the
 * chainId, which the adapter injects into every tx before signing (so a LUX tx
 * binds to 96369 and can't be replayed on another EVM network).
 *
 * The adapter matches the duck-typed shape core.js expects:
 *   { name, chainId, derivationPath(index), getAddress(priv,pub),
 *     signTransaction(priv, tx, pub), signMessage?(priv, msg) }
 *
 * @param {object} chain a CHAINS entry.
 * @returns {object} a ChainAdapter ready to register in a core registry.
 */
export function chainAdapterFor(chain) {
  if (!chain || typeof chain !== "object") {
    throw new Error("chainAdapterFor requires a chain entry");
  }
  if (chain.family !== FAMILY.EVM) {
    throw new Error(
      "chainAdapterFor only builds EVM-family adapters; got family=" +
        chain.family
    );
  }
  return {
    name: chain.id, // registered under the chain id, e.g. "lux"
    family: chain.family,
    chainId: chain.chainId,
    nativeSymbol: chain.nativeCurrency.symbol,
    derivationPath: evmPath, // EVM coin-type 60, shared across EVM networks

    /**
     * Derive the 0x EIP-55 address from a secp256k1 public key (LUX uses the
     * same Ethereum-style address format as every EVM chain).
     * @param {Uint8Array} _privateKey unused (address comes from the pubkey).
     * @param {Uint8Array} publicKey 33-byte compressed (or 65-byte) secp256k1.
     * @returns {Promise<string>} 0x-prefixed checksummed address.
     */
    async getAddress(_privateKey, publicKey) {
      return evm.addressFromPublicKey(publicKey);
    },

    /**
     * Sign an EIP-1559 transaction for THIS network. The chain's chainId is
     * forced onto the tx (an explicit tx.chainId must match, or it is rejected)
     * so the signed envelope is bound to LUX (96369) and not replayable.
     * @param {Uint8Array} privateKey 32-byte secp256k1 key (from the core).
     * @param {object} tx EIP-1559 fields (chainId optional; injected if absent).
     * @returns {Promise<object>} evm.sign() result (raw, rawHex, hash, from, …).
     */
    async signTransaction(privateKey, tx) {
      if (
        tx.chainId != null &&
        BigInt(tx.chainId) !== BigInt(chain.chainId)
      ) {
        throw new Error(
          "tx.chainId " + tx.chainId + " does not match " + chain.id +
            " chainId " + chain.chainId
        );
      }
      const bound = { ...tx, chainId: chain.chainId };
      const privHex = "0x" + evm.bytesToHex(privateKey);
      return evm.sign(bound, privHex);
    },
  };
}

/**
 * Register a chain's adapter into a core ChainAdapter registry, under the chain
 * id. After this, wallet.getAddress(chain.id) and wallet.signTransaction(
 * chain.id, tx) work for that network.
 *
 * @param {object} registry a core registry (from createRegistry()/the shared one).
 * @param {object|string} chainOrId a CHAINS entry or its id.
 * @returns {object} the registered adapter.
 */
export function registerChain(registry, chainOrId) {
  const chain =
    typeof chainOrId === "string" ? getChain(chainOrId) : chainOrId;
  if (!chain) throw new Error("registerChain: unknown chain " + chainOrId);
  const adapter = chainAdapterFor(chain);
  return registry.register(chain.id, adapter);
}

/**
 * Register EVERY EVM-family chain in CHAINS into a registry (LUX, LUX testnet,
 * Ethereum). Returns the list of registered chain ids.
 * @param {object} registry a core registry.
 * @returns {string[]} the chain ids registered.
 */
export function registerAllEvmChains(registry) {
  const ids = [];
  for (const chain of chainsByFamily(FAMILY.EVM)) {
    registerChain(registry, chain);
    ids.push(chain.id);
  }
  return ids;
}

export default {
  FAMILY,
  CHAINS,
  getChain,
  listChains,
  chainsByFamily,
  chainAdapterFor,
  registerChain,
  registerAllEvmChains,
};
