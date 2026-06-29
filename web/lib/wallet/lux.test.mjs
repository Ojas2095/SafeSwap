// SafeSwap wallet — LUX chain test.  node web/lib/wallet/lux.test.mjs
//
// LUX Network's C-Chain is an Avalanche-fork EVM, so the wallet HOLDS LUX with
// NO new signing code: it registers LUX as a chain (chains.js) that routes
// through the existing evm.js adapter. This suite proves, with no network:
//
//   1. CHAIN REGISTRY (ALWAYS run; dep-free data):
//      - LUX mainnet is registered with chainId 96369, testnet with 96368.
//      - native symbol LUX, 18 decimals; an RPC + explorer are present.
//      - both LUX chains route through the EVM family.
//      - chainAdapterFor(lux) yields an EVM-style adapter named "lux".
//
//   2. ADDRESS DERIVATION (SKIP-GUARDED on @scure + @noble):
//      - a wallet built from the canonical test mnemonic derives a LUX address
//        that is a valid 0x EIP-55 address AND equals the wallet's Ethereum
//        address (EVM chains share coin-type 60 — one key, every EVM network).
//
//   3. SIGNING via the EVM adapter (SKIP-GUARDED on @noble/secp256k1):
//      - signing a LUX tx through the registered adapter binds chainId 96369,
//        reports `from` = the derived LUX address, and yields a type-0x02 raw
//        tx whose RLP carries 96369 (0x17871).
//      - a tx that explicitly sets a CONFLICTING chainId is rejected.
//
// The dep-free registry checks always run; the HD/signing checks SKIP GREEN
// when @scure/@noble are not installed, matching core.test.mjs / evm.test.mjs.

import { createRegistry, fromMnemonic, isHdAvailable } from "./core.js";
import {
  CHAINS,
  FAMILY,
  getChain,
  listChains,
  chainsByFamily,
  chainAdapterFor,
  registerChain,
  registerAllEvmChains,
} from "./chains.js";
import { bytesToHex, hexToBytes, encodeTx } from "./evm.js";

// --- tiny harness -----------------------------------------------------------
let pass = 0, fail = 0, skip = 0;
function ok(name, cond) {
  if (cond) { pass++; console.log("  ok   - " + name); }
  else { fail++; console.log("  FAIL - " + name); }
}
function eq(name, got, exp) {
  if (got === exp) { pass++; console.log("  ok   - " + name); }
  else { fail++; console.log("  FAIL - " + name + "\n        got: " + got + "\n        exp: " + exp); }
}
function skipped(name, why) { skip++; console.log("  SKIP - " + name + (why ? " (" + why + ")" : "")); }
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

(async function run() {
  // ===== 1. CHAIN REGISTRY (ALWAYS run; dep-free) ==========================
  console.log("wallet/chains.js — LUX is registered (chainId + metadata)");
  {
    const lux = getChain("lux");
    const luxTest = getChain("lux-testnet");

    ok("LUX mainnet is registered", Boolean(lux));
    ok("LUX testnet is registered", Boolean(luxTest));

    eq("LUX mainnet chainId is 96369", lux.chainId, 96369);
    eq("LUX testnet chainId is 96368", luxTest.chainId, 96368);

    eq("LUX native symbol is LUX", lux.nativeCurrency.symbol, "LUX");
    eq("LUX native decimals is 18", lux.nativeCurrency.decimals, 18);
    eq("LUX testnet native symbol is LUX", luxTest.nativeCurrency.symbol, "LUX");

    eq("LUX mainnet is not flagged testnet", lux.testnet, false);
    eq("LUX testnet is flagged testnet", luxTest.testnet, true);

    ok("LUX routes through the EVM family", lux.family === FAMILY.EVM && lux.family === "evm");
    ok("LUX testnet routes through the EVM family", luxTest.family === FAMILY.EVM);

    ok("LUX carries an RPC URL", Array.isArray(lux.rpcUrls) && lux.rpcUrls.length > 0 && /^https?:\/\//.test(lux.rpcUrls[0]));
    ok("LUX carries a block explorer URL",
      Array.isArray(lux.blockExplorerUrls) && /^https?:\/\//.test(lux.blockExplorerUrls[0]));
    ok("LUX testnet carries its own RPC URL", luxTest.rpcUrls[0] !== lux.rpcUrls[0]);

    ok("listChains includes both LUX networks",
      listChains().some((c) => c.id === "lux") &&
      listChains().some((c) => c.id === "lux-testnet"));
    ok("chainsByFamily('evm') includes LUX",
      chainsByFamily("evm").some((c) => c.id === "lux"));

    // The chain entry is frozen (data is immutable).
    ok("CHAINS is frozen", Object.isFrozen(CHAINS));

    // chainAdapterFor builds an EVM-style adapter named after the chain id.
    const adapter = chainAdapterFor(lux);
    eq("adapter name is the chain id 'lux'", adapter.name, "lux");
    eq("adapter carries LUX chainId 96369", adapter.chainId, 96369);
    eq("adapter native symbol is LUX", adapter.nativeSymbol, "LUX");
    eq("adapter EVM derivation path is coin-type 60", adapter.derivationPath(0), "m/44'/60'/0'/0/0");
    ok("adapter exposes getAddress + signTransaction",
      typeof adapter.getAddress === "function" && typeof adapter.signTransaction === "function");
  }

  // ===== registry wiring (ALWAYS run; dep-free) ============================
  console.log("\nwallet/chains.js — registerChain wires LUX into a core registry");
  {
    const reg = createRegistry();
    registerChain(reg, "lux");
    ok("registry now lists 'lux'", reg.list().includes("lux"));
    ok("get('lux') returns the LUX adapter", reg.get("lux") && reg.get("lux").chainId === 96369);

    const reg2 = createRegistry();
    const ids = registerAllEvmChains(reg2);
    ok("registerAllEvmChains registers lux + lux-testnet + ethereum",
      ids.includes("lux") && ids.includes("lux-testnet") && ids.includes("ethereum"));
    ok("registry2 lists every registered EVM chain", reg2.list().length === ids.length);

    // a non-EVM family entry would be refused by the EVM adapter builder.
    rejectsSync("chainAdapterFor refuses a non-EVM family",
      () => chainAdapterFor({ id: "x", family: "solana" }), "EVM-family");
  }

  // ===== 2. ADDRESS DERIVATION (skip-guarded) ==============================
  console.log("\nwallet/chains.js — a LUX address derives (EVM-style)");
  // Canonical Hardhat/Foundry test mnemonic; account 0 at m/44'/60'/0'/0/0
  // is the well-known 0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266.
  const MNEMONIC = "test test test test test test test test test test test junk";
  const EXPECTED_ADDR = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
  let luxAddrLower = null;

  if (await isHdAvailable()) {
    const reg = createRegistry();
    registerAllEvmChains(reg);
    const w = await fromMnemonic(MNEMONIC, { adapterRegistry: reg });

    let luxAddr;
    try {
      luxAddr = await w.getAddress("lux");
    } catch (e) {
      if (e && e.name === "DependencyUnavailableError") {
        skipped("LUX address derives (needs @noble/hashes for keccak)", "npm --prefix web i");
      } else {
        throw e;
      }
    }
    if (luxAddr) {
      ok("LUX address is a valid 0x EIP-55 address", /^0x[0-9a-fA-F]{40}$/.test(luxAddr));
      eq("LUX address matches the known EVM vector",
        luxAddr.toLowerCase(), EXPECTED_ADDR.toLowerCase());
      const ethAddr = await w.getAddress("ethereum");
      eq("LUX address equals the Ethereum address (shared EVM coin-type 60)",
        luxAddr, ethAddr);
      luxAddrLower = luxAddr.toLowerCase();
    }
  } else {
    skipped("LUX address derives", "@scure not installed; run `npm --prefix web i`");
    skipped("LUX address matches the known EVM vector", "@scure not installed");
    skipped("LUX address equals the Ethereum address", "@scure not installed");
  }

  // ===== 3. SIGNING via the EVM adapter (skip-guarded) =====================
  console.log("\nwallet/chains.js — a LUX tx signs via the EVM adapter (binds 96369)");
  if (await isHdAvailable()) {
    const reg = createRegistry();
    registerAllEvmChains(reg);
    const w = await fromMnemonic(MNEMONIC, { adapterRegistry: reg });

    const luxTx = {
      // chainId intentionally omitted — the adapter injects LUX's 96369.
      nonce: 0,
      maxPriorityFeePerGas: 1000000000n, // 1 gwei
      maxFeePerGas: 20000000000n,        // 20 gwei
      gasLimit: 21000,
      to: "0x3535353535353535353535353535353535353535",
      value: 1000000000000000000n,       // 1 LUX
      data: "0x",
      accessList: [],
    };

    // chainId 96369 -> minimal big-endian bytes 0x017871 -> RLP item 0x83017871.
    const CHAINID_RLP = "83017871";

    let signed;
    try {
      signed = await w.signTransaction("lux", luxTx);
    } catch (e) {
      if (e && e.name === "DependencyUnavailableError") {
        skipped("LUX tx signs via the EVM adapter (needs @noble/secp256k1)", "npm --prefix web i");
      } else {
        throw e;
      }
    }

    if (signed) {
      ok("signed LUX tx is a type-0x02 (EIP-1559) raw tx", signed.rawHex.startsWith("0x02"));
      ok("signed LUX tx RLP carries chainId 96369 (0x017871)",
        signed.rawHex.includes(CHAINID_RLP));
      ok("signed LUX tx reports a `from` address", /^0x[0-9a-fA-F]{40}$/.test(signed.from));
      if (luxAddrLower) {
        eq("signed LUX tx `from` = the derived LUX address",
          signed.from.toLowerCase(), luxAddrLower);
      }
      ok("signed LUX tx exposes r/s/yParity", signed.r && signed.s && signed.yParity != null);

      // independent cross-check: the adapter-bound chainId equals the unsigned
      // envelope's chainId (dep-free encodeTx with chainId 96369 carries 0x017871).
      const unsignedHex = bytesToHex(encodeTx({ ...luxTx, chainId: 96369 }));
      ok("unsigned LUX envelope independently encodes chainId 96369",
        unsignedHex.includes(CHAINID_RLP));

      // a CONFLICTING explicit chainId must be rejected (anti-replay guard).
      await rejects("LUX adapter rejects a conflicting tx.chainId",
        () => w.signTransaction("lux", { ...luxTx, chainId: 1 }),
        "does not match");

      // signing for LUX TESTNET binds 96368 (0x017870 -> RLP 0x83017870), a
      // different network than mainnet.
      const signedTestnet = await w.signTransaction("lux-testnet", luxTx);
      ok("signed LUX TESTNET tx carries chainId 96368 (0x017870)",
        signedTestnet.rawHex.includes("83017870"));
      ok("LUX mainnet and testnet produce different raw txs (distinct chainId)",
        signed.rawHex !== signedTestnet.rawHex);
    }
  } else {
    skipped("LUX tx signs via the EVM adapter", "@scure not installed; run `npm --prefix web i`");
    skipped("LUX adapter rejects a conflicting tx.chainId", "@scure not installed");
  }

  console.log("\n" + pass + " passed, " + fail + " failed, " + skip + " skipped");
  if (fail > 0) process.exit(1);
})();

// --- helpers ----------------------------------------------------------------
/** Synchronous reject check (for non-async throwers). */
function rejectsSync(name, fn, matchSubstr) {
  try {
    fn();
    fail++; console.log("  FAIL - " + name + " (did not throw)");
  } catch (e) {
    const msg = (e && e.message) || String(e);
    const good = !matchSubstr || msg.includes(matchSubstr);
    if (good) { pass++; console.log("  ok   - " + name); }
    else { fail++; console.log("  FAIL - " + name + " (wrong message: " + msg + ")"); }
  }
}
