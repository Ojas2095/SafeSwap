// SafeSwap wallet FLAVOURS — the curated open-source wallet menu.
//
// The kcolbchain wallet is built zero-framework and security-first, but it does
// not pretend to be the only wallet worth running. This module is a small,
// honest catalogue: the OSS wallets we consider good company (with their real
// licenses + chain support), and the closed-but-ubiquitous wallets we stay
// INTEROPERABLE with via standard interfaces (EIP-6963 / WalletConnect / the
// Solana wallet-standard).
//
// It is pure data — no imports, no side effects — so the UI can render a
// "choose your flavour" / "also works with" picker, and tests can assert the
// shape. License strings are SPDX-style identifiers.
//
// Verified at time of writing (2026): licenses are taken from each project's
// public repository LICENSE file / SPDX headers.
//
// -------------------------------------------------------------------------
// NODE TEST: covered by core.test.mjs (flavours data-shape section).
// -------------------------------------------------------------------------

"use strict";

/**
 * Curated open-source wallet flavours. Each entry:
 *   { name, license, chains: string[], url, note }
 * `chains` uses coarse families ("EVM", "Solana", "Cosmos", "Bitcoin").
 *
 * @type {ReadonlyArray<{name:string,license:string,chains:string[],url:string,note:string}>}
 */
export const OSS_WALLETS = Object.freeze([
  {
    name: "Rabby",
    license: "MIT",
    chains: ["EVM"],
    url: "https://github.com/RabbyHub/Rabby",
    note: "DeFi-focused; pre-transaction risk scanning and gas/chain awareness.",
  },
  {
    name: "Rainbow",
    license: "GPL-3.0",
    chains: ["EVM"],
    url: "https://github.com/rainbow-me/rainbow",
    note: "Mobile-first EVM wallet; polished UX, open source under GPL-3.",
  },
  {
    name: "Brave Wallet",
    license: "MPL-2.0",
    chains: ["EVM", "Solana"],
    url: "https://github.com/brave/brave-core",
    note: "Built into the Brave browser; native EVM + Solana, no extension needed.",
  },
  {
    name: "Ambire",
    license: "GPL-3.0",
    chains: ["EVM"],
    url: "https://github.com/AmbireTech/wallet",
    note: "Smart-account (ERC-4337) wallet; gas abstraction and recovery.",
  },
  {
    name: "Keplr",
    license: "Apache-2.0",
    chains: ["Cosmos", "EVM"],
    url: "https://github.com/chainapsis/keplr-wallet",
    note: "The de-facto Cosmos/IBC wallet; also supports EVM chains.",
  },
  {
    name: "Taho",
    license: "GPL-3.0",
    chains: ["EVM"],
    url: "https://github.com/tahowallet/extension",
    note: "Community-owned; the trusted/untrusted partition this core follows.",
  },
]);

/**
 * Closed-source-but-interoperable wallets. NOT open source, so they are kept
 * out of OSS_WALLETS, but SafeSwap connects to them over standard interfaces.
 * Each entry carries `oss: false` and an `interop` field naming the protocol.
 *
 * @type {ReadonlyArray<{name:string,license:string,chains:string[],url:string,note:string,oss:boolean,interop:string}>}
 */
export const INTEROP_ONLY = Object.freeze([
  {
    name: "MetaMask",
    license: "Proprietary",
    chains: ["EVM"],
    url: "https://metamask.io",
    note: "Most-installed EVM wallet; relicensed off open source.",
    oss: false,
    interop: "EIP-6963 / EIP-1193",
  },
  {
    name: "Phantom",
    license: "Proprietary",
    chains: ["Solana", "EVM"],
    url: "https://phantom.app",
    note: "Leading Solana wallet; also EVM + Bitcoin.",
    oss: false,
    interop: "Solana Wallet Standard / EIP-6963",
  },
  {
    name: "WalletConnect",
    license: "Apache-2.0 (protocol)",
    chains: ["EVM", "Solana", "Cosmos"],
    url: "https://walletconnect.network",
    note: "A connection protocol, not a wallet; bridges to hundreds of wallets.",
    oss: false,
    interop: "WalletConnect v2 relay",
  },
]);

/**
 * Everything in one list, each tagged with `oss` true/false. Handy for a single
 * combined picker that visually separates OSS from interop-only.
 * @returns {Array<object>}
 */
export function allFlavours() {
  return [
    ...OSS_WALLETS.map((w) => ({ ...w, oss: true })),
    ...INTEROP_ONLY.map((w) => ({ ...w })),
  ];
}

export default { OSS_WALLETS, INTEROP_ONLY, allFlavours };
