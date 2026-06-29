# kcolbchain wallet (SafeSwap)

A small, security-first, multi-chain HD wallet that runs **entirely in the
browser** with **no bundler and no build step**. It derives EVM (Ethereum and
EVM-compatible) and Solana keys from a single BIP-39 recovery phrase, and is
designed so the trusted key/sign code is small enough to read in one sitting.

Doctrine: zero-framework, minimal dependencies, MIT, security-first, vanilla
ES modules. The dependency-free parts (RLP, EIP-55 checksum, the EIP-1559
transaction envelope, base58) are **hand-written** and covered by tests with
known vectors. Cryptographic primitives that must not be hand-rolled (hashing,
secp256k1 / ed25519 signing, BIP-32/39) come from audited `@noble` / `@scure`
libraries.

---

## 1. Trusted / untrusted partition (Taho-style)

Wallets get compromised at the seam between **the code that holds keys** and
**the code that draws buttons**. We split those into two partitions and let
information flow in exactly one direction.

```
  ┌─────────────────────────── UNTRUSTED (UI) ───────────────────────────┐
  │  web/index.html  →  the "Wallet" tab module script                    │
  │    • renders inputs/buttons, the flavours menu                        │
  │    • calls the core's PUBLIC API only                                 │
  │    • reads back PUBLIC values: addresses, and the freshly-generated   │
  │      mnemonic the user explicitly asked to create (shown once)        │
  │    • NEVER sees a private key or seed                                 │
  └───────────────────────────────────┬───────────────────────────────────┘
                                       │  public API (create / import /
                                       │  getAddress / signTx / signMessage)
                                       ▼
  ┌──────────────────────────── TRUSTED CORE ────────────────────────────┐
  │  web/lib/wallet/core.js                                               │
  │    • owns the seed + derived private keys (in-memory only)            │
  │    • minimal deps (see §2); isolated from the DOM                     │
  │    • returns addresses + signatures, never raw key material           │
  │                                                                       │
  │  web/lib/wallet/adapters/evm.js     (chain adapter)                   │
  │  web/lib/wallet/adapters/solana.js  (chain adapter)                   │
  │    • hand-written, dep-free chain encodings (RLP, EIP-55, EIP-1559,   │
  │      base58) + a single audited signing primitive each               │
  └───────────────────────────────────────────────────────────────────────┘
```

Rules of the partition:

- **No DOM in the core.** `core.js` and the adapters never touch `document`,
  `window`, network, or storage. They are pure functions over key material plus
  Web Crypto. This makes them testable under Node and impossible to phish via
  the page.
- **One-way data flow.** The UI sends intents in (create, import, sign *this*
  transaction) and gets public results back (address, signature). Private keys
  and the seed never cross the boundary.
- **The mnemonic is shown once, on the user's request.** When the user clicks
  "Create new wallet", the UI displays the phrase so it can be written down,
  then hides it. It is never persisted by the UI, never logged, never sent.
- **In-memory by default.** Closing the tab or clicking "Forget" discards the
  in-memory wallet. There is no silent disk/`localStorage` copy of the seed.
  (An encrypted-at-rest keystore — AES-GCM + PBKDF2 via Web Crypto — is the
  documented next step; until then the written phrase is the source of truth.)

The shell wiring (`web/index.html`) is deliberately defensive: it probes the
core's exported method names and degrades to a clear notice if `core.js` or an
adapter is absent, so a partial checkout never blanks the page.

---

## 2. The minimal dependency set — and why each is unavoidable

Everything that can be hand-written and tested against known vectors **is**
hand-written (RLP, EIP-55, EIP-1559 envelope, base58). We take a dependency
**only** on primitives where rolling our own would be a security regression.
All are tiny, audited, zero-transitive-dependency libraries from the same two
authors (`@noble` / `@scure` by Paul Miller), which is exactly the trust
surface we want to keep small.

| Bare specifier        | Used for                                              | Why we don't hand-write it |
|-----------------------|-------------------------------------------------------|----------------------------|
| `@noble/hashes`       | SHA-256 / HMAC-SHA-512 helpers (BIP-32 plumbing, misc) | Constant-time, audited hash impls; a hand-rolled SHA is a foot-gun. |
| `@noble/hashes/sha3`  | `keccak_256` — EVM address derivation + EIP-55 checksum + tx hashing | Keccak ≠ SHA-3-final; subtle padding differences silently produce wrong addresses. Must be audited. |
| `@noble/secp256k1`    | ECDSA signing + public-key recovery for EVM            | Elliptic-curve code must be constant-time and side-channel-resistant. Never hand-roll. |
| `@noble/ed25519`      | EdDSA signing for Solana                               | Same: a hand-rolled ed25519 leaks the key. |
| `@scure/bip32`        | HD key derivation (BIP-32 / SLIP-10 paths)             | Correct, audited derivation; subtle off-by-one in the derivation breaks recovery interop with every other wallet. |
| `@scure/bip39`        | Mnemonic generation/validation + seed (PBKDF2)         | Wordlist + checksum + PBKDF2 must match the standard bit-for-bit or phrases won't restore elsewhere. |

What we **do** hand-write (dep-free, in the adapters, with test vectors):

- **RLP** encoding (EVM legacy fields, access lists).
- **EIP-55** mixed-case address checksum.
- **EIP-1559** typed-transaction (`0x02`) envelope assembly.
- **base58** (Solana address / key encoding).

> These are pure byte manipulation with well-published test vectors, so a small
> tested implementation is safer (and lighter) than another dependency.

### How the browser resolves the bare specifiers (no build)

`web/index.html` ships an **import map** in `<head>` that maps each bare
specifier to a **version-pinned** `esm.sh` URL:

```html
<script type="importmap">
{ "imports": {
  "@noble/hashes":      "https://esm.sh/@noble/hashes@1.5.0?bundle",
  "@noble/hashes/":     "https://esm.sh/@noble/hashes@1.5.0/",
  "@noble/hashes/sha3": "https://esm.sh/@noble/hashes@1.5.0/sha3?bundle",
  "@noble/secp256k1":   "https://esm.sh/@noble/secp256k1@2.1.0?bundle",
  "@noble/ed25519":     "https://esm.sh/@noble/ed25519@2.1.0?bundle",
  "@scure/bip32":       "https://esm.sh/@scure/bip32@1.4.0?bundle",
  "@scure/bip39":       "https://esm.sh/@scure/bip39@1.4.0?bundle",
  "@scure/bip39/":      "https://esm.sh/@scure/bip39@1.4.0/"
}}
</script>
```

- The core and adapters `import … from "@noble/secp256k1"` etc. — **bare
  specifiers, no URLs in the source.** The same imports resolve from
  `web/node_modules` under Node for the test suite.
- **Versions are pinned, not `@latest`.** This is the one place we trust most;
  an unpinned tag is a supply-chain hole. Bumping a version is a reviewed change.
- The trailing-slash entries (`@noble/hashes/`, `@scure/bip39/`) let subpaths
  such as `@scure/bip39/wordlists/english` resolve without extra map entries.

---

## 3. The chain-adapter model

The core is chain-agnostic: it owns the seed and the BIP-32 master key and
exposes derived key material to **adapters**. Each adapter is one
semantic-versioned module that fully encapsulates a chain's specifics:

An adapter is expected to provide (names are illustrative — the core registers
whatever the adapter exports):

```js
export const adapter = {
  id: "evm",                      // stable key the UI/core address by
  name: "Ethereum / EVM",
  derivationPath: "m/44'/60'/0'/0/0",
  // derive: take the BIP-32 node / private key the core hands over →
  deriveAddress(node) { /* keccak_256(pubkey)[-20:] → EIP-55 checksum */ },
  // sign a chain-native transaction object →
  signTransaction(node, tx) { /* RLP + EIP-1559 envelope + secp256k1 */ },
  // sign an arbitrary message (EIP-191 / personal_sign) →
  signMessage(node, msg) { /* ... */ },
};
```

- **EVM adapter** (`adapters/evm.js`): path `m/44'/60'/0'/0/0`, `keccak_256`
  address + EIP-55 checksum, RLP + EIP-1559 envelope, `@noble/secp256k1`.
- **Solana adapter** (`adapters/solana.js`): path `m/44'/501'/0'/0'`
  (ed25519, hardened-only per SLIP-10), base58 address, `@noble/ed25519`.

The UI registers both at startup and asks the core for each chain's address.
Adapters never reach into the core's internals; the core hands an adapter the
minimum key material it needs and gets back only public results.

---

## 4. How to fork-add a chain

Adding a chain touches **only new files** — no existing route, adapter, or the
core changes. That is the whole point of the adapter model.

1. **Create `web/lib/wallet/adapters/<chain>.js`.** Export an adapter object
   with the shape in §3: a stable `id`, a human `name`, the BIP-44
   `derivationPath` for the chain (see SLIP-44 for the coin type), and
   `deriveAddress` / `signTransaction` / `signMessage`.
2. **Reuse audited primitives.** Pull hashing/curve code from the existing
   `@noble`/`@scure` deps. If the chain needs a curve already in the import map
   (secp256k1 or ed25519), no new dependency is required. If it genuinely needs
   a new primitive, add a **pinned** import-map entry in `web/index.html` and
   document why in §2 — new dependencies are a reviewed decision.
3. **Hand-write the dep-free encoding** (address format, tx serialization) in
   the adapter, and add `web/lib/wallet/<chain>.test.mjs` with **known test
   vectors** (a published address for a known seed, a known signed tx). The
   suite must stay green with or without `npm i`: import the signing lib inside
   the test and **skip gracefully** if it is unavailable.
4. **Register it in the UI.** In `web/index.html`'s Wallet-tab module script,
   the loader already probes `adapters/<name>.js`; wire your new adapter into
   the same registration call and add an address row to the panel.
5. **Optionally add it to `flavours.js`** if you want to surface a related
   open-source wallet for that chain (interop-only — see the note below).

No other agent's files need to change to add a chain.

### EVM-compatible networks are *data*, not new code (the LUX case)

A chain whose execution layer is an **EVM** (Ethereum, or an Avalanche-fork
C-Chain like **LUX Network**) needs **no new signing code at all** — the
`evm.js` adapter already produces the right address format and EIP-1559
envelope. Such a network is registered as a row of *metadata* in
`web/lib/wallet/chains.js`:

```js
lux: {
  id: "lux",
  name: "Lux Mainnet (C-Chain)",
  family: "evm",            // routes through evm.js
  chainId: 96369,           // testnet is 96368
  nativeCurrency: { name: "Lux", symbol: "LUX", decimals: 18 },
  rpcUrls: ["https://api.lux.network/ext/bc/C/rpc"],   // placeholder
  blockExplorerUrls: ["https://explore.lux.network"],
}
```

`chains.js` then builds a core `ChainAdapter` for the entry
(`chainAdapterFor`) that reuses `evm.addressFromPublicKey` /`evm.sign`, and
**injects the chain's `chainId` into every transaction before signing** so the
signed EIP-1559 envelope is bound to that network (LUX `96369`) and can't be
replayed elsewhere. `registerChain(registry, "lux")` /
`registerAllEvmChains(registry)` wire those adapters into the core registry, so
`wallet.getAddress("lux")` and `wallet.signTransaction("lux", tx)` work. EVM
networks share BIP-44 coin-type 60, so a single derived account holds the same
address on Ethereum and on LUX. Covered by `web/lib/wallet/lux.test.mjs`.

---

## 5. The "flavours" menu (interop only)

`web/lib/wallet/flavours.js` exports a small, static list of open-source
wallets, rendered in the Wallet tab. It exists to point users who want a
full-featured wallet at projects that **interoperate with the same open
standards** SafeSwap uses (BIP-39 / BIP-32, EIP-191 / EIP-4361). It is
**interop-only**: SafeSwap is not affiliated with and does not endorse any
listed project. The list ships an explicit interop note that the UI renders
verbatim. Verify any wallet yourself before trusting it with funds.

---

## 6. Manual test note

The dependency-free parts (RLP, EIP-55, EIP-1559 envelope, base58) have tests
with **known vectors** that always run under plain Node — no `npm i` needed.

The **signing** tests need the audited noble/scure libraries. Install them and
run the full suite:

```sh
cd web && npm i && node lib/wallet/*.test.mjs
```

- The signing tests **import the noble/scure lib and skip gracefully** if it is
  unavailable, so the suite is green **with or without** `npm i` — the
  dep-free vector tests always run and must always pass.
- **No pytest.** These are `.mjs` Node tests; they are intentionally separate
  from the repo's Python test suite.
