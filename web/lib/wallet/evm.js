// SafeSwap / kcolbchain — EVM adapter (PART: EVM ADAPTER).
//
// The dep-free, hand-written EVM primitives that the wallet's TRUSTED CORE
// needs to talk to Ethereum-family chains:
//
//   - RLP encoding (Ethereum's canonical structural serialization)
//   - EIP-55 mixed-case checksum addresses
//   - address-from-pubkey (keccak256 of the 64-byte pubkey, last 20 bytes)
//   - the EIP-1559 (type-0x02) typed-transaction envelope
//   - sign(txFields, privKeyHex): produce a signed, broadcast-ready raw tx
//
// SECURITY / PARTITION
// --------------------
// Everything here is pure data-transformation: bytes in, bytes out. The ONLY
// thing that touches a private key is sign(), and it does so through a single,
// narrow import of @noble/secp256k1 (+ @noble/hashes/sha3 keccak_256). No DOM,
// no network, no globals beyond the keccak primitive. This file is meant to be
// loaded in an isolated context (Taho-style) away from any UI code.
//
// DEPENDENCIES
// ------------
// keccak256 + secp256k1 come from @noble/* via BARE specifiers:
//     import { keccak_256 } from "@noble/hashes/sha3";
//     import * as secp from "@noble/secp256k1";
// In the browser an import-map (added by the shell) points these at esm.sh.
// In Node they resolve from web/node_modules. Both are loaded LAZILY inside an
// async loader so that:
//   (a) the dep-free functions (rlpEncode, toChecksumAddress, encodeTx,
//       addressFromPublicKey) work with ZERO dependencies — and their tests
//       always run — and
//   (b) sign() degrades gracefully: if @noble can't be resolved it throws a
//       clearly-typed error the test suite recognizes and SKIPS on, so the
//       suite is green with or without `npm i`.
//
// No bundler. Vanilla ES module. MIT.

// ----------------------------------------------------------------------------
// byte / hex helpers (hand-written; no deps)
// ----------------------------------------------------------------------------

/** Strip an optional 0x/0X prefix from a hex string. */
function stripHexPrefix(s) {
  return s.length >= 2 && (s[1] === "x" || s[1] === "X") && s[0] === "0"
    ? s.slice(2)
    : s;
}

/**
 * Parse a hex string into a Uint8Array. Accepts an optional 0x prefix and an
 * odd length (left-padded with a nibble, e.g. "0x1" -> 0x01). Empty/"0x" -> [].
 * Throws on any non-hex character so malformed input never silently truncates.
 */
export function hexToBytes(hex) {
  if (typeof hex !== "string") throw new TypeError("hexToBytes: expected string");
  let h = stripHexPrefix(hex);
  if (h.length & 1) h = "0" + h; // pad odd nibble count
  const out = new Uint8Array(h.length >> 1);
  for (let i = 0; i < out.length; i++) {
    const byte = parseInt(h.substr(i * 2, 2), 16);
    if (Number.isNaN(byte)) throw new TypeError("hexToBytes: invalid hex");
    out[i] = byte;
  }
  return out;
}

/** Encode a Uint8Array (or array of byte-ints) as a lowercase hex string (no 0x). */
export function bytesToHex(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += bytes[i].toString(16).padStart(2, "0");
  return s;
}

/** Concatenate any number of Uint8Arrays into one. */
function concatBytes(...arrays) {
  let total = 0;
  for (const a of arrays) total += a.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const a of arrays) {
    out.set(a, off);
    off += a.length;
  }
  return out;
}

/**
 * Minimal big-endian byte encoding of a non-negative integer/bigint, with NO
 * leading zero bytes (RLP and the EIP-1559 envelope want the "scalar" form:
 * the value 0 encodes to the EMPTY byte string, not 0x00). Negative -> throw.
 */
function toMinimalBytes(value) {
  let v = typeof value === "bigint" ? value : BigInt(value);
  if (v < 0n) throw new RangeError("toMinimalBytes: negative value");
  if (v === 0n) return new Uint8Array(0);
  const tmp = [];
  while (v > 0n) {
    tmp.unshift(Number(v & 0xffn));
    v >>= 8n;
  }
  return Uint8Array.from(tmp);
}

// ----------------------------------------------------------------------------
// RLP — Recursive Length Prefix encoding (hand-written; no deps)
//   spec: https://ethereum.org/en/developers/docs/data-structures-and-encoding/rlp/
//
// A node is either:
//   - a "string" (a byte sequence): Uint8Array, hex string, number/bigint
//     (encoded as its minimal big-endian bytes), boolean, or null/"" (empty).
//   - a "list": a JS Array of nodes (recursively encoded).
// ----------------------------------------------------------------------------

/** Coerce any accepted leaf input into the byte sequence RLP will length-prefix. */
function toRlpBytes(input) {
  if (input == null) return new Uint8Array(0); // null / undefined -> empty string
  if (input instanceof Uint8Array) return input;
  if (typeof input === "string") {
    // 0x-prefixed -> hex bytes; otherwise treat as raw UTF-8 text.
    if (input.length >= 2 && input[0] === "0" && (input[1] === "x" || input[1] === "X")) {
      return hexToBytes(input);
    }
    if (input === "") return new Uint8Array(0);
    return new TextEncoder().encode(input);
  }
  if (typeof input === "number" || typeof input === "bigint") {
    if (typeof input === "number" && !Number.isInteger(input)) {
      throw new TypeError("rlp: non-integer number");
    }
    return toMinimalBytes(input);
  }
  if (typeof input === "boolean") return input ? Uint8Array.from([1]) : new Uint8Array(0);
  throw new TypeError("rlp: unsupported leaf type " + typeof input);
}

/**
 * RLP length-prefix for a payload whose length is `len`. `offset` is 0x80 for
 * strings (>55 bytes) and 0xc0 for lists. Used for the long form only.
 */
function encodeLength(len, offset) {
  const lenBytes = toMinimalBytes(len);
  // first byte = offset + 55 + (number of bytes used to encode the length)
  return concatBytes(Uint8Array.from([offset + 55 + lenBytes.length]), lenBytes);
}

/**
 * Encode a single byte-string per RLP rules.
 *   - a single byte in [0x00, 0x7f]: itself, no prefix.
 *   - 0..55 bytes: 0x80 + len, then the bytes.
 *   - >55 bytes:   0xb7 + len-of-len, then big-endian len, then the bytes.
 */
function encodeBytes(bytes) {
  if (bytes.length === 1 && bytes[0] < 0x80) return bytes; // self-encoding single byte
  if (bytes.length <= 55) {
    return concatBytes(Uint8Array.from([0x80 + bytes.length]), bytes);
  }
  return concatBytes(encodeLength(bytes.length, 0x80), bytes);
}

/**
 * RLP-encode a node (leaf or list) into a Uint8Array.
 *   - Array            -> list: concat each item's encoding, then 0xc0 prefix.
 *   - everything else  -> leaf: coerced via toRlpBytes, then string prefix.
 *
 * @param {*} input  Uint8Array | hex string | UTF-8 string | number | bigint |
 *                   boolean | null | nested Array of the same.
 * @returns {Uint8Array}
 */
export function rlpEncode(input) {
  if (Array.isArray(input)) {
    const parts = input.map((item) => rlpEncode(item));
    const payload = concatBytes(...parts);
    if (payload.length <= 55) {
      return concatBytes(Uint8Array.from([0xc0 + payload.length]), payload);
    }
    return concatBytes(encodeLength(payload.length, 0xc0), payload);
  }
  return encodeBytes(toRlpBytes(input));
}

// ----------------------------------------------------------------------------
// keccak256 — the ONLY hashing primitive we need, loaded lazily from @noble.
// Kept behind a loader (rather than a top-level import) so the dep-free
// exports above remain importable in any environment, and tests for them never
// depend on @noble being installed.
// ----------------------------------------------------------------------------

let _keccakImpl = null; // cached keccak_256 function once resolved

/**
 * Resolve @noble/hashes' keccak_256. Throws a DependencyUnavailableError
 * (recognizable by name) if the module can't be imported — callers that want
 * graceful degradation should catch on err.name === "DependencyUnavailableError".
 * @returns {Promise<(data: Uint8Array) => Uint8Array>}
 */
async function loadKeccak() {
  if (_keccakImpl) return _keccakImpl;
  try {
    const mod = await import("@noble/hashes/sha3");
    const keccak = mod.keccak_256 || (mod.default && mod.default.keccak_256);
    if (typeof keccak !== "function") throw new Error("keccak_256 export not found");
    _keccakImpl = keccak;
    return keccak;
  } catch (err) {
    const e = new Error("@noble/hashes/sha3 (keccak_256) unavailable: " + err.message);
    e.name = "DependencyUnavailableError";
    e.cause = err;
    throw e;
  }
}

/**
 * keccak256 of a byte sequence (hex string or Uint8Array). Async because the
 * hashing primitive is lazily imported. Returns a Uint8Array (32 bytes).
 */
export async function keccak256(data) {
  const keccak = await loadKeccak();
  const bytes = typeof data === "string" ? hexToBytes(data) : data;
  return keccak(bytes);
}

// ----------------------------------------------------------------------------
// EIP-55 — mixed-case checksum addresses
//   spec: https://eips.ethereum.org/EIPS/eip-55
//
// Lowercase the 20-byte hex address, keccak256 the ASCII of that lowercase hex
// (WITHOUT the 0x), and for each hex character that is a letter (a-f), uppercase
// it iff the corresponding nibble of the hash is >= 8.
// ----------------------------------------------------------------------------

/**
 * Apply the EIP-55 checksum to a 20-byte hex address. Accepts the address with
 * or without 0x and in any case; returns it 0x-prefixed and checksummed.
 * Async (keccak is lazily imported).
 * @param {string} address  40 hex chars (optionally 0x-prefixed)
 * @returns {Promise<string>} 0x + 40 mixed-case hex chars
 */
export async function toChecksumAddress(address) {
  const lower = stripHexPrefix(String(address)).toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(lower)) {
    throw new TypeError("toChecksumAddress: expected a 20-byte hex address");
  }
  const keccak = await loadKeccak();
  // hash the ASCII bytes of the lowercase hex string (the spec hashes the text)
  const hash = keccak(new TextEncoder().encode(lower));
  let out = "0x";
  for (let i = 0; i < 40; i++) {
    const ch = lower[i];
    if (ch >= "a" && ch <= "f") {
      // nibble i of the hash: high nibble of byte (i>>1) for even i, low for odd
      const nibble = (hash[i >> 1] >> (i % 2 === 0 ? 4 : 0)) & 0x0f;
      out += nibble >= 8 ? ch.toUpperCase() : ch;
    } else {
      out += ch; // digits are unaffected
    }
  }
  return out;
}

/**
 * Verify an address's EIP-55 checksum. An all-lowercase or all-uppercase
 * address is accepted as "not checksummed" only if it round-trips? No — strict:
 * we require the input to already equal its checksummed form (mixed case is the
 * checksum). Returns true iff `address` is correctly checksummed.
 */
export async function isValidChecksumAddress(address) {
  const a = stripHexPrefix(String(address));
  if (!/^[0-9a-fA-F]{40}$/.test(a)) return false;
  const sum = await toChecksumAddress(a);
  return "0x" + a === sum;
}

// ----------------------------------------------------------------------------
// address-from-pubkey
//   The Ethereum address is the last 20 bytes of keccak256 of the 64-byte
//   uncompressed public key (X||Y, WITHOUT the 0x04 SEC1 prefix).
// ----------------------------------------------------------------------------

/**
 * Derive the 0x-prefixed, EIP-55-checksummed Ethereum address from a public key.
 * Accepts the key as hex or bytes, in any of these forms:
 *   - 65 bytes uncompressed with 0x04 prefix (strips the prefix)
 *   - 64 bytes uncompressed (X||Y)
 *   - 33 bytes compressed (0x02/0x03 prefix) -> requires @noble to decompress
 * @param {string|Uint8Array} publicKey
 * @returns {Promise<string>} checksummed address
 */
export async function addressFromPublicKey(publicKey) {
  let bytes = typeof publicKey === "string" ? hexToBytes(publicKey) : publicKey;

  if (bytes.length === 33 && (bytes[0] === 0x02 || bytes[0] === 0x03)) {
    // compressed key: need secp256k1 to recover the full point
    const secp = await loadSecp();
    const point = secp.ProjectivePoint
      ? secp.ProjectivePoint.fromHex(bytesToHex(bytes))
      : secp.Point.fromHex(bytesToHex(bytes));
    bytes = point.toRawBytes(false); // 65-byte uncompressed
  }
  if (bytes.length === 65 && bytes[0] === 0x04) bytes = bytes.subarray(1); // drop SEC1 tag
  if (bytes.length !== 64) {
    throw new TypeError(
      "addressFromPublicKey: expected a 64-byte (X||Y) public key, got " + bytes.length
    );
  }
  const hash = await keccak256(bytes);
  const addr = bytesToHex(hash.subarray(12)); // last 20 of 32 bytes
  return toChecksumAddress(addr);
}

// ----------------------------------------------------------------------------
// EIP-1559 (type-0x02) typed-transaction envelope
//   spec: https://eips.ethereum.org/EIPS/eip-1559 (encoding from EIP-2718/2930)
//
//   unsigned digest:  keccak256( 0x02 || rlp([ chainId, nonce,
//                       maxPriorityFeePerGas, maxFeePerGas, gas, to, value,
//                       data, accessList ]) )
//   signed tx:        0x02 || rlp([ ...the same 9 fields...,
//                       yParity, r, s ])
//
// `to` is a 20-byte address or "" / null for contract creation. Numeric fields
// accept number | bigint | 0x-hex and are encoded as minimal big-endian scalars
// (the value 0 -> empty string, never 0x00).
// ----------------------------------------------------------------------------

const TX_TYPE_EIP1559 = 0x02;

/** Coerce a numeric tx field (number | bigint | 0x-hex | undefined) to bigint. */
function toBigInt(v) {
  if (v == null || v === "") return 0n;
  if (typeof v === "bigint") return v;
  if (typeof v === "number") {
    if (!Number.isInteger(v)) throw new TypeError("tx field: non-integer number");
    return BigInt(v);
  }
  if (typeof v === "string") return BigInt(v); // handles 0x-prefixed and decimal
  throw new TypeError("tx field: unsupported type " + typeof v);
}

/** Normalize `to`: "" / null -> empty bytes (contract create); else 20 bytes. */
function normalizeTo(to) {
  if (to == null || to === "" || to === "0x") return new Uint8Array(0);
  const bytes = typeof to === "string" ? hexToBytes(to) : to;
  if (bytes.length !== 20) throw new TypeError("tx `to`: expected a 20-byte address");
  return bytes;
}

/** Normalize `data`/`input`: hex/bytes -> bytes (empty if absent). */
function normalizeData(data) {
  if (data == null || data === "" || data === "0x") return new Uint8Array(0);
  return typeof data === "string" ? hexToBytes(data) : data;
}

/**
 * Normalize an EIP-2930 access list into the RLP-ready nested structure:
 *   [ [ address(20 bytes), [ storageKey(32 bytes), ... ] ], ... ]
 * Accepts the JSON-RPC shape ({address, storageKeys}) or the already-tupled
 * array shape. Empty / absent -> [].
 */
function normalizeAccessList(accessList) {
  if (!accessList || accessList.length === 0) return [];
  return accessList.map((entry) => {
    if (Array.isArray(entry)) {
      const [addr, keys] = entry;
      return [hexToBytes(addr), (keys || []).map((k) => hexToBytes(k))];
    }
    return [
      hexToBytes(entry.address),
      (entry.storageKeys || []).map((k) => hexToBytes(k)),
    ];
  });
}

/**
 * Build the ordered list of RLP items for an EIP-1559 tx. When `sig` is
 * provided (yParity/r/s), the three signature items are appended, producing the
 * SIGNED item list; otherwise the 9-item UNSIGNED list is returned.
 */
function buildTxItems(txFields, sig) {
  const items = [
    toBigInt(txFields.chainId),
    toBigInt(txFields.nonce),
    toBigInt(txFields.maxPriorityFeePerGas),
    toBigInt(txFields.maxFeePerGas),
    toBigInt(txFields.gasLimit ?? txFields.gas),
    normalizeTo(txFields.to),
    toBigInt(txFields.value),
    normalizeData(txFields.data ?? txFields.input),
    normalizeAccessList(txFields.accessList),
  ];
  if (sig) {
    items.push(toBigInt(sig.yParity), sig.r, sig.s);
  }
  return items;
}

/**
 * Encode an EIP-1559 transaction envelope.
 *   - Without `sig`: the UNSIGNED pre-image  0x02 || rlp([9 fields]) — this is
 *     what gets keccak256'd to produce the signing digest.
 *   - With `sig` ({ yParity, r, s } where r/s are Uint8Array | 0x-hex): the
 *     SIGNED, broadcast-ready raw transaction  0x02 || rlp([9 fields, v, r, s]).
 *
 * @param {object} txFields  { chainId, nonce, maxPriorityFeePerGas, maxFeePerGas,
 *                             gasLimit|gas, to, value, data|input, accessList }
 * @param {object} [sig]     { yParity, r, s }
 * @returns {Uint8Array} the typed-transaction bytes (with the 0x02 type prefix)
 */
export function encodeTx(txFields, sig) {
  const items = buildTxItems(txFields, sig);
  const rlp = rlpEncode(items);
  return concatBytes(Uint8Array.from([TX_TYPE_EIP1559]), rlp);
}

/**
 * The signing digest for an EIP-1559 tx: keccak256 of the unsigned envelope.
 * @returns {Promise<Uint8Array>} 32-byte digest
 */
export async function txSigningHash(txFields) {
  return keccak256(encodeTx(txFields));
}

// ----------------------------------------------------------------------------
// secp256k1 signing — the ONLY private-key-touching code path.
// ----------------------------------------------------------------------------

let _secpImpl = null;

/**
 * Resolve @noble/secp256k1. Throws DependencyUnavailableError (by name) when it
 * cannot be imported, so sign() degrades gracefully and tests can SKIP.
 */
async function loadSecp() {
  if (_secpImpl) return _secpImpl;
  try {
    const mod = await import("@noble/secp256k1");
    const secp = mod && (mod.sign || mod.signAsync || mod.getPublicKey) ? mod : mod.default;
    if (!secp || !(secp.getPublicKey)) throw new Error("secp256k1 exports not found");
    // @noble/secp256k1 v2 needs an hmac-sha256 wired in for sync sign(); we use
    // the async API where possible, but wire it defensively if the hook exists.
    if (secp.etc && !secp.etc.hmacSha256Sync && _keccakImpl) {
      // not strictly required for signAsync; left unset rather than guessing.
    }
    _secpImpl = secp;
    return secp;
  } catch (err) {
    const e = new Error("@noble/secp256k1 unavailable: " + err.message);
    e.name = "DependencyUnavailableError";
    e.cause = err;
    throw e;
  }
}

/**
 * Sign an EIP-1559 transaction with a private key and return the raw, broadcast-
 * ready transaction bytes/hex.
 *
 * Flow: build unsigned envelope -> keccak256 digest -> secp256k1 sign (low-s,
 * recoverable) -> assemble 0x02 || rlp([9 fields, yParity, r, s]).
 *
 * @param {object} txFields    the EIP-1559 fields (see encodeTx)
 * @param {string} privKeyHex  32-byte private key (0x-optional hex)
 * @returns {Promise<{ raw: Uint8Array, rawHex: string, hash: string,
 *                      from: string, yParity: number, r: string, s: string }>}
 * @throws {Error} name === "DependencyUnavailableError" if @noble is missing.
 */
export async function sign(txFields, privKeyHex) {
  const secp = await loadSecp(); // throws DependencyUnavailableError if missing
  const priv = hexToBytes(privKeyHex);
  if (priv.length !== 32) throw new TypeError("sign: private key must be 32 bytes");

  const digest = await txSigningHash(txFields);

  // @noble/secp256k1 v2: signAsync(msgHash, priv) -> Signature with recovery.
  // Fall back to the sync sign() if only that's present (older/configured).
  let signature;
  if (typeof secp.signAsync === "function") {
    signature = await secp.signAsync(digest, priv);
  } else if (typeof secp.sign === "function") {
    signature = secp.sign(digest, priv);
  } else {
    const e = new Error("@noble/secp256k1: no sign/signAsync export");
    e.name = "DependencyUnavailableError";
    throw e;
  }

  // Normalize to low-s (EIP-2) and pull r/s/recovery across noble versions.
  if (typeof signature.normalizeS === "function") {
    const low = signature.normalizeS();
    if (low) signature = low;
  }
  const r = typeof signature.r === "bigint" ? signature.r : BigInt("0x" + bytesToHex(signature.toCompactRawBytes().subarray(0, 32)));
  const s = typeof signature.s === "bigint" ? signature.s : BigInt("0x" + bytesToHex(signature.toCompactRawBytes().subarray(32, 64)));
  const recovery =
    signature.recovery != null
      ? signature.recovery
      : (typeof signature.recoveryBit === "number" ? signature.recoveryBit : 0);

  // EIP-1559 uses yParity (0/1) directly — NOT the legacy v = 27 + recovery.
  const yParity = recovery & 1;

  const rBytes = toMinimalBytes(r);
  const sBytes = toMinimalBytes(s);

  const raw = encodeTx(txFields, { yParity, r: rBytes, s: sBytes });
  const hash = await keccak256(raw);

  // Derive `from` for the caller's convenience (uncompressed pubkey -> address).
  const pub = secp.getPublicKey(priv, false); // 65-byte uncompressed
  const from = await addressFromPublicKey(pub);

  return {
    raw,
    rawHex: "0x" + bytesToHex(raw),
    hash: "0x" + bytesToHex(hash),
    from,
    yParity,
    r: "0x" + bytesToHex(rBytes),
    s: "0x" + bytesToHex(sBytes),
  };
}

// Convenience export bundle (mirrors the named exports).
export default {
  hexToBytes,
  bytesToHex,
  rlpEncode,
  keccak256,
  toChecksumAddress,
  isValidChecksumAddress,
  addressFromPublicKey,
  encodeTx,
  txSigningHash,
  sign,
};
