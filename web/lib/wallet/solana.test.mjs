// SafeSwap wallet — Solana adapter tests (PART: SOLANA ADAPTER). Pure Node:
//   node web/lib/wallet/solana.test.mjs
//
// Dependency-free parts are checked against KNOWN TEST VECTORS and ALWAYS run:
//   - base58 encode/decode (incl. the SystemProgram id + leading zeros)
//   - compact-u16 (shortvec) encode/decode
//   - SystemProgram::Transfer message serialization (golden bytes, field-walked)
//   - address(pubkey) = base58(pubkey)
//
// The signing test uses a deterministic Ed25519 vector (RFC 8032 makes Ed25519
// signatures deterministic for a given seed+message, so the signature below is
// reproducible). It is SKIP-GUARDED: if neither Web Crypto Ed25519 nor
// @noble/ed25519 is available, the case is skipped (counted, not failed) so the
// suite stays green with or without `npm i`.

import {
  base58Encode,
  base58Decode,
  encodeCompactU16,
  decodeCompactU16,
  createTransferMessage,
  address,
  sign,
  hasSubtleEd25519,
  SYSTEM_PROGRAM_ID,
  SolanaSigningUnavailableError,
} from "./solana.js";

// --- harness ----------------------------------------------------------------
let pass = 0, fail = 0, skip = 0;
function ok(name, cond) {
  if (cond) { pass++; console.log("  ok   - " + name); }
  else { fail++; console.log("  FAIL - " + name); }
}
function eq(name, a, b) {
  const good = JSON.stringify(a) === JSON.stringify(b);
  if (good) { pass++; console.log("  ok   - " + name); }
  else { fail++; console.log("  FAIL - " + name + "\n        got: " + JSON.stringify(a) + "\n        exp: " + JSON.stringify(b)); }
}
function skipped(name, why) {
  skip++; console.log("  skip - " + name + (why ? " (" + why + ")" : ""));
}

// --- byte utils for vectors -------------------------------------------------
function fromHex(h) {
  const a = new Uint8Array(h.length / 2);
  for (let i = 0; i < a.length; i++) a[i] = parseInt(h.substr(i * 2, 2), 16);
  return a;
}
function hex(a) {
  return [...new Uint8Array(a)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// --- 1. base58 known vectors ------------------------------------------------
{
  // 32 zero bytes -> 32 '1's == the canonical SystemProgram id
  eq("base58: 32 zero bytes -> System Program id",
    base58Encode(new Uint8Array(32)), SYSTEM_PROGRAM_ID);
  eq("base58: System Program id is 32 '1's", SYSTEM_PROGRAM_ID, "1".repeat(32));

  // a 32-byte pubkey (seed 0x00..0x1f's public key) -> known address string
  const pubHex = "03a107bff3ce10be1d70dd18e74bc09967e4d6309ba50d5f1ddc8664125531b8";
  eq("base58: known 32-byte pubkey hex -> base58",
    base58Encode(fromHex(pubHex)), "FAe4sisG95oZ42w7buUn5qEE4TAnfTTFPiguZUHmhiF");

  // ASCII classic vector
  eq("base58: 'Hello World!' -> 2NEpo7TZRRrLZSi2U",
    base58Encode(new TextEncoder().encode("Hello World!")), "2NEpo7TZRRrLZSi2U");

  // leading-zero preservation
  eq("base58: [0,0,0,1] -> '1112'", base58Encode(new Uint8Array([0, 0, 0, 1])), "1112");
  eq("base58: '' (empty) -> ''", base58Encode(new Uint8Array(0)), "");

  // decode round-trips
  eq("base58: decode pubkey round-trips to hex",
    hex(base58Decode("FAe4sisG95oZ42w7buUn5qEE4TAnfTTFPiguZUHmhiF")), pubHex);
  eq("base58: decode System Program id -> 32 zero bytes",
    hex(base58Decode(SYSTEM_PROGRAM_ID)), "00".repeat(32));
  eq("base58: decode '1112' -> [0,0,0,1]",
    hex(base58Decode("1112")), "00000001");
  eq("base58: decode 'Hello World!' vector",
    new TextDecoder().decode(base58Decode("2NEpo7TZRRrLZSi2U")), "Hello World!");

  // invalid characters rejected (0, O, I, l are not in the alphabet)
  let threw = false;
  try { base58Decode("0OIl"); } catch (_) { threw = true; }
  ok("base58: invalid characters rejected", threw);
}

// --- 2. compact-u16 (shortvec) vectors --------------------------------------
{
  const cases = [
    [0, [0]],
    [1, [1]],
    [127, [127]],
    [128, [128, 1]],
    [255, [255, 1]],
    [256, [128, 2]],
    [16383, [255, 127]],
    [16384, [128, 128, 1]],
    [65535, [255, 255, 3]],
  ];
  for (const [n, expected] of cases) {
    eq("compactU16 encode " + n, Array.from(encodeCompactU16(n)), expected);
    const dec = decodeCompactU16(Uint8Array.from(expected), 0);
    eq("compactU16 decode " + n + " value", dec.value, n);
    eq("compactU16 decode " + n + " length", dec.length, expected.length);
  }

  // decode honors an offset into a larger buffer
  const buf = Uint8Array.from([0xaa, 0xbb, 128, 1, 0xcc]);
  const d = decodeCompactU16(buf, 2);
  eq("compactU16 decode at offset value", d.value, 128);
  eq("compactU16 decode at offset length", d.length, 2);

  // out of range on encode
  let threw = false;
  try { encodeCompactU16(65536); } catch (_) { threw = true; }
  ok("compactU16 encode rejects >65535", threw);
}

// --- 3. SystemProgram transfer message serialization ------------------------
{
  const from = fromHex("03a107bff3ce10be1d70dd18e74bc09967e4d6309ba50d5f1ddc8664125531b8");
  const to = new Uint8Array(32).fill(0x11);
  const recentBlockhash = new Uint8Array(32).fill(0x22);

  // golden bytes, field-walked & confirmed against the Solana wire layout:
  //  header[1,0,1] | acctCount(3) | from | to | sysProg(32x00) | blockhash |
  //  instrCount(1) | progIdx(2) | acctCount(2) | accts[0,1] | dataLen(12=0c) |
  //  u32 transferIndex(2) LE | u64 lamports(1) LE
  const golden =
    "0100010303a107bff3ce10be1d70dd18e74bc09967e4d6309ba50d5f1ddc8664125531b8" +
    "1111111111111111111111111111111111111111111111111111111111111111" +
    "0000000000000000000000000000000000000000000000000000000000000000" +
    "2222222222222222222222222222222222222222222222222222222222222222" +
    "01020200010c020000000100000000000000";

  const msg = createTransferMessage({ from, to, lamports: 1, recentBlockhash });
  eq("transfer message: length is 150 bytes", msg.length, 150);
  eq("transfer message: serializes to expected golden bytes", hex(msg), golden);

  // base58-string inputs are accepted and produce the same bytes
  const msg2 = createTransferMessage({
    from: address(from),
    to: address(to),
    lamports: 1n, // BigInt lamports path
    recentBlockhash: base58Encode(recentBlockhash),
  });
  eq("transfer message: base58 inputs + BigInt lamports match golden", hex(msg2), golden);

  // a larger lamports value encodes little-endian u64 correctly
  const big = createTransferMessage({ from, to, lamports: 0x0102030405n, recentBlockhash });
  eq("transfer message: u64 lamports tail is little-endian",
    hex(big).slice(-16), "0504030201000000");
}

// --- 4. address(pubkey) = base58(pubkey) ------------------------------------
{
  const pub = fromHex("03a107bff3ce10be1d70dd18e74bc09967e4d6309ba50d5f1ddc8664125531b8");
  eq("address: 32-byte pubkey -> base58 string",
    address(pub), "FAe4sisG95oZ42w7buUn5qEE4TAnfTTFPiguZUHmhiF");
  let threw = false;
  try { address(new Uint8Array(31)); } catch (_) { threw = true; }
  ok("address: rejects non-32-byte input", threw);
}

// --- 5. signing (skip-guarded, deterministic Ed25519 vector) ----------------
{
  // seed = bytes 0x00..0x1f ; public key = 03a107...531b8 ; Ed25519 over the
  // ASCII message "safeswap" is deterministic, so this signature is fixed.
  const seed = fromHex("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f");
  const message = new TextEncoder().encode("safeswap");
  const expectedSig =
    "da8bd7017de66c533423ae90eaacd06bc140aea1749e76e8c15f51badbb950cc" +
    "2aaa00b74603aed41ff5aedc10ba92f54d7cf206964cb9f64a61be9cb9feb902";

  // Decide whether ANY signer is available; if not, skip without failing.
  let available = await hasSubtleEd25519();
  if (!available) {
    try { await import("@noble/ed25519"); available = true; } catch (_) { available = false; }
  }

  if (!available) {
    skipped("sign: deterministic Ed25519 vector", "no Web Crypto Ed25519 nor @noble/ed25519");
    skipped("sign: 64-byte secretKey (seed||pub) uses seed", "no signer available");
  } else {
    try {
      const sig = await sign(message, seed);
      eq("sign: 32-byte seed produces expected signature", hex(sig), expectedSig);

      // 64-byte Solana keypair (seed || pub): first 32 bytes are the seed, so
      // the signature must be identical.
      const pub = fromHex("03a107bff3ce10be1d70dd18e74bc09967e4d6309ba50d5f1ddc8664125531b8");
      const keypair64 = new Uint8Array(64);
      keypair64.set(seed, 0);
      keypair64.set(pub, 32);
      const sig64 = await sign(message, keypair64);
      eq("sign: 64-byte secretKey (seed||pub) matches 32-byte seed", hex(sig64), expectedSig);
    } catch (e) {
      if (e instanceof SolanaSigningUnavailableError) {
        skipped("sign: deterministic Ed25519 vector", "signer unavailable at call time");
        skipped("sign: 64-byte secretKey (seed||pub) uses seed", "signer unavailable");
      } else {
        throw e;
      }
    }
  }
}

console.log("\n" + pass + " passed, " + fail + " failed, " + skip + " skipped");
if (fail > 0) process.exit(1);
