// SafeSwap wallet — Solana adapter (PART: SOLANA ADAPTER).
//
// A small, dependency-free Solana primitive layer for the kcolbchain wallet:
//   - base58 encode/decode (Bitcoin/Solana alphabet)        — hand-written
//   - compact-u16 (shortvec) length encoding/decoding        — hand-written
//   - SystemProgram::Transfer legacy message serializer      — hand-written
//   - address(pubkey) = base58(ed25519 32-byte public key)
//   - sign(messageBytes, secretKey) via Web Crypto Ed25519,
//     with an @noble/ed25519 fallback (skip-guarded — see below)
//
// SECURITY / TRUSTED CORE. Signing is the sensitive surface. It is kept
// deliberately tiny and has NO UI imports. We prefer the platform's audited
// Ed25519 (globalThis.crypto.subtle); only if that is unavailable do we reach
// for @noble/ed25519 (a bare specifier the shell's import-map / node_modules
// resolves). Secret-key bytes are handled as a transient Uint8Array and never
// logged, stored, or returned.
//
// Pure ES module, no bundler. Crypto via globalThis.crypto.subtle so the same
// file runs in the browser and in Node (v19+ exposes Web Crypto globally).

// --- base58 -----------------------------------------------------------------
// Bitcoin/Solana alphabet (no 0, O, I, l). Encoding is big-endian base-256 ->
// base-58 with leading-zero bytes mapped to leading '1's (and vice versa on
// decode) so byte-length round-trips exactly.

const B58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

// reverse lookup: char code -> digit value (or -1)
const B58_MAP = (() => {
  const m = new Int16Array(128).fill(-1);
  for (let i = 0; i < B58_ALPHABET.length; i++) {
    m[B58_ALPHABET.charCodeAt(i)] = i;
  }
  return m;
})();

export function base58Encode(bytes) {
  const b = toBytes(bytes);
  // count leading zero bytes -> leading '1's
  let zeros = 0;
  while (zeros < b.length && b[zeros] === 0) zeros++;

  // base-256 -> base-58 via repeated long-division-by-accumulation
  const digits = []; // little-endian base-58 digits
  for (let i = zeros; i < b.length; i++) {
    let carry = b[i];
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j] << 8;
      digits[j] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }

  let out = "1".repeat(zeros);
  for (let k = digits.length - 1; k >= 0; k--) out += B58_ALPHABET[digits[k]];
  return out;
}

export function base58Decode(str) {
  if (typeof str !== "string") throw new TypeError("base58Decode expects a string");
  // leading '1's -> leading zero bytes
  let zeros = 0;
  while (zeros < str.length && str[zeros] === "1") zeros++;

  const bytes = []; // little-endian base-256 digits
  for (let i = zeros; i < str.length; i++) {
    const code = str.charCodeAt(i);
    const val = code < 128 ? B58_MAP[code] : -1;
    if (val < 0) throw new Error("invalid base58 character: " + JSON.stringify(str[i]));
    let carry = val;
    for (let j = 0; j < bytes.length; j++) {
      carry += bytes[j] * 58;
      bytes[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }

  const out = new Uint8Array(zeros + bytes.length);
  for (let k = 0; k < bytes.length; k++) out[zeros + k] = bytes[bytes.length - 1 - k];
  return out;
}

// --- compact-u16 (shortvec) -------------------------------------------------
// Solana's array-length prefix: 1-3 bytes, 7 bits per byte, little-endian, high
// bit = continuation. Max value 0xffff (65535). Used to prefix the count of
// signatures, account keys, and instructions in a serialized message.

export function encodeCompactU16(n) {
  if (!Number.isInteger(n) || n < 0 || n > 0xffff) {
    throw new RangeError("compact-u16 out of range (0..65535): " + n);
  }
  const out = [];
  let v = n;
  for (;;) {
    const b = v & 0x7f;
    v >>= 7;
    if (v === 0) {
      out.push(b);
      break;
    }
    out.push(b | 0x80);
  }
  return new Uint8Array(out);
}

// Decode a compact-u16 from `bytes` starting at `offset`.
// Returns { value, length } where length is bytes consumed (1..3).
export function decodeCompactU16(bytes, offset = 0) {
  const b = toBytes(bytes);
  let value = 0;
  let shift = 0;
  let i = offset;
  for (let count = 0; count < 3; count++) {
    if (i >= b.length) throw new Error("compact-u16: unexpected end of input");
    const byte = b[i++];
    value |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      if (value > 0xffff) throw new Error("compact-u16: value exceeds u16");
      return { value, length: i - offset };
    }
    shift += 7;
  }
  throw new Error("compact-u16: too long (>3 bytes)");
}

// --- address ----------------------------------------------------------------
// A Solana address is the base58 of a 32-byte ed25519 public key.

export const PUBLIC_KEY_LENGTH = 32;
// SystemProgram is the all-zero program id; base58 is 32 '1's.
export const SYSTEM_PROGRAM_ID = "11111111111111111111111111111111";

export function address(publicKey) {
  const pk = toBytes(publicKey);
  if (pk.length !== PUBLIC_KEY_LENGTH) {
    throw new Error("public key must be 32 bytes, got " + pk.length);
  }
  return base58Encode(pk);
}

// --- SystemProgram transfer message serializer ------------------------------
// Builds a *legacy* (v0-prefix-free) transaction message containing exactly one
// SystemProgram::Transfer instruction. Layout (Solana wire format):
//
//   MessageHeader:
//     numRequiredSignatures        u8   = 1   (the `from` account)
//     numReadonlySignedAccounts    u8   = 0
//     numReadonlyUnsignedAccounts  u8   = 1   (the program id)
//   accountKeys:   compact-u16 count, then 32 bytes each
//     [0] from   (signer, writable)
//     [1] to     (writable)
//     [2] SystemProgram (readonly, not signer)
//   recentBlockhash: 32 bytes
//   instructions:  compact-u16 count (=1), then one CompiledInstruction:
//     programIdIndex  u8 = 2
//     accounts:       compact-u16 count (=2), then [0, 1]  (from, to)
//     data:           compact-u16 len (=12), then:
//        u32 instructionIndex = 2 (Transfer)  little-endian
//        u64 lamports                          little-endian
//
// `from`, `to`, `recentBlockhash` may be 32-byte Uint8Arrays or base58 strings.
// `lamports` may be a Number (safe-integer) or a BigInt.
export function createTransferMessage({ from, to, lamports, recentBlockhash }) {
  const fromKey = asPublicKey(from, "from");
  const toKey = asPublicKey(to, "to");
  const blockhash = asPublicKey(recentBlockhash, "recentBlockhash"); // also 32 bytes
  const programId = base58Decode(SYSTEM_PROGRAM_ID); // 32 zero bytes

  const lamp = toU64(lamports);

  // header
  const header = new Uint8Array([1, 0, 1]);

  // account keys: from, to, systemProgram
  const keys = [fromKey, toKey, programId];
  const keyCount = encodeCompactU16(keys.length);

  // instruction data: u32 index(=2) + u64 lamports, both little-endian
  const data = new Uint8Array(12);
  writeU32LE(data, 0, 2);
  writeU64LE(data, 4, lamp);

  // compiled instruction
  const instrParts = [];
  instrParts.push(new Uint8Array([2])); // programIdIndex -> systemProgram at index 2
  instrParts.push(encodeCompactU16(2)); // 2 accounts
  instrParts.push(new Uint8Array([0, 1])); // from(0), to(1)
  instrParts.push(encodeCompactU16(data.length));
  instrParts.push(data);
  const instruction = concat(instrParts);

  const instrCount = encodeCompactU16(1);

  return concat([
    header,
    keyCount,
    ...keys,
    blockhash,
    instrCount,
    instruction,
  ]);
}

// --- signing (TRUSTED CORE) -------------------------------------------------
// sign(messageBytes, secretKey) -> 64-byte Uint8Array signature.
//
// `secretKey` is either a 32-byte ed25519 seed (private scalar source) or a
// 64-byte expanded key (seed || public, the Solana keypair format); in the
// 64-byte case we use the first 32 bytes as the seed.
//
// Resolution order:
//   1) Web Crypto Ed25519 (globalThis.crypto.subtle) — preferred, audited.
//   2) @noble/ed25519 (bare specifier) — fallback if subtle Ed25519 is absent.
// If neither is available, throws SolanaSigningUnavailableError so callers (and
// the test suite) can SKIP gracefully rather than fail.

export class SolanaSigningUnavailableError extends Error {
  constructor(message) {
    super(message || "no Ed25519 signer available (Web Crypto or @noble/ed25519)");
    this.name = "SolanaSigningUnavailableError";
  }
}

// PKCS#8 prefix for an Ed25519 private key carrying a raw 32-byte seed.
// 302e020100300506032b657004220420 || seed(32) == valid PKCS8 OneAsymmetricKey.
const PKCS8_ED25519_PREFIX = Uint8Array.from([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06,
  0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
]);

function seedOf(secretKey) {
  const sk = toBytes(secretKey);
  if (sk.length === 32) return sk;
  if (sk.length === 64) return sk.slice(0, 32); // seed || pub
  throw new Error("secretKey must be 32 (seed) or 64 (seed||pub) bytes, got " + sk.length);
}

// Is Web Crypto Ed25519 usable here? Cached after first probe.
let _subtleEd25519 = undefined; // undefined = not probed, true/false after
export async function hasSubtleEd25519() {
  if (_subtleEd25519 !== undefined) return _subtleEd25519;
  const subtle = globalThis.crypto && globalThis.crypto.subtle;
  if (!subtle) return (_subtleEd25519 = false);
  try {
    await subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
    return (_subtleEd25519 = true);
  } catch (_) {
    return (_subtleEd25519 = false);
  }
}

async function signSubtle(message, seed) {
  const subtle = globalThis.crypto.subtle;
  const pkcs8 = concat([PKCS8_ED25519_PREFIX, seed]);
  const key = await subtle.importKey("pkcs8", pkcs8, { name: "Ed25519" }, false, ["sign"]);
  const sig = await subtle.sign({ name: "Ed25519" }, key, message);
  return new Uint8Array(sig);
}

let _noble = undefined; // undefined = not probed, module or null after
async function loadNoble() {
  if (_noble !== undefined) return _noble;
  try {
    // bare specifier: import-map (browser) / node_modules (node) resolves it.
    const mod = await import("@noble/ed25519");
    _noble = mod && (mod.default && mod.default.signAsync ? mod.default : mod);
  } catch (_) {
    _noble = null;
  }
  return _noble;
}

async function signNoble(message, seed) {
  const noble = await loadNoble();
  if (!noble) throw new SolanaSigningUnavailableError();
  // noble ed25519 v2: signAsync(message, privateKey) -> Promise<Uint8Array>
  if (typeof noble.signAsync === "function") return await noble.signAsync(message, seed);
  if (typeof noble.sign === "function") return await noble.sign(message, seed);
  throw new SolanaSigningUnavailableError("@noble/ed25519 has no sign function");
}

export async function sign(messageBytes, secretKey) {
  const message = toBytes(messageBytes);
  const seed = seedOf(secretKey);
  if (await hasSubtleEd25519()) {
    return await signSubtle(message, seed);
  }
  const noble = await loadNoble();
  if (noble) return await signNoble(message, seed);
  throw new SolanaSigningUnavailableError();
}

// --- byte helpers -----------------------------------------------------------

function toBytes(x) {
  if (x instanceof Uint8Array) return x;
  if (Array.isArray(x)) return Uint8Array.from(x);
  if (x instanceof ArrayBuffer) return new Uint8Array(x);
  if (ArrayBuffer.isView(x)) return new Uint8Array(x.buffer, x.byteOffset, x.byteLength);
  throw new TypeError("expected bytes (Uint8Array/Array/ArrayBuffer)");
}

function asPublicKey(x, name) {
  const b = typeof x === "string" ? base58Decode(x) : toBytes(x);
  if (b.length !== 32) throw new Error(name + " must be 32 bytes, got " + b.length);
  return b;
}

function concat(parts) {
  let len = 0;
  for (const p of parts) len += p.length;
  const out = new Uint8Array(len);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function writeU32LE(buf, offset, value) {
  buf[offset] = value & 0xff;
  buf[offset + 1] = (value >>> 8) & 0xff;
  buf[offset + 2] = (value >>> 16) & 0xff;
  buf[offset + 3] = (value >>> 24) & 0xff;
}

function writeU64LE(buf, offset, value) {
  let v = typeof value === "bigint" ? value : BigInt(value);
  for (let i = 0; i < 8; i++) {
    buf[offset + i] = Number(v & 0xffn);
    v >>= 8n;
  }
}

function toU64(lamports) {
  const v = typeof lamports === "bigint" ? lamports : BigInt(lamports);
  if (v < 0n || v > 0xffffffffffffffffn) throw new RangeError("lamports out of u64 range");
  return v;
}
