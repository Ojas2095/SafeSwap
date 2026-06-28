// SafeSwap — SIWE session test for lib/session.js.
//
// Pure Node, no deps:  node web/lib/session.test.mjs
//
// Verifies, without any network or browser:
//   1. buildSiweMessage emits every required EIP-4361 field, in order, and
//      generateNonce is fresh each call (and >= 8 alphanumeric chars).
//   2. signIn() with a fake provider that returns a signature -> isAuthed()
//      true, getAccount() set, and the SIWE message it signed has all fields
//      plus a brand-new nonce (different from a prior signIn).
//   3. signIn() calls personal_sign with [hexMessage, address] in that order.
//   4. signOut() -> isAuthed() false, getAccount() null, getSession() null.
//   5. The session persists to the (fake) localStorage and a *new* session
//      instance pointed at the same storage loads it (reload survives).
//   6. A signIn that the wallet rejects leaves the session signed out.

import {
  createSession,
  buildSiweMessage,
  generateNonce,
  utf8ToHex,
} from "./session.js";

let pass = 0;
let fail = 0;
function ok(name, cond) {
  if (cond) { pass++; console.log("  ok   - " + name); }
  else { fail++; console.log("  FAIL - " + name); }
}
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

// --- fake localStorage -----------------------------------------------------
function makeStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => void map.set(k, String(v)),
    removeItem: (k) => void map.delete(k),
    _map: map,
  };
}

// --- fake EIP-1193 provider that records what it was asked to sign ---------
function makeProvider(sig = "0xSIGNATURE") {
  return {
    calls: [],
    request({ method, params }) {
      this.calls.push({ method, params });
      if (method === "personal_sign") return Promise.resolve(sig);
      return Promise.resolve(null);
    },
  };
}

// A provider that rejects the signing request (user hits "Reject").
function makeRejectingProvider() {
  return {
    request({ method }) {
      if (method === "personal_sign") {
        return Promise.reject(new Error("User rejected the request"));
      }
      return Promise.resolve(null);
    },
  };
}

const ADDR = "0xAbCdEf0000000000000000000000000000001234";

(async function run() {
  console.log("lib/session.js — SIWE / EIP-4361");

  // ---- 1. message shape + nonce freshness --------------------------------
  {
    const nonceA = generateNonce();
    const nonceB = generateNonce();
    ok("generateNonce is alphanumeric and >= 8 chars",
      /^[A-Za-z0-9]{8,}$/.test(nonceA));
    ok("generateNonce is fresh each call", nonceA !== nonceB);

    const msg = buildSiweMessage({
      domain: "localhost:8000",
      address: ADDR,
      statement: "Sign in to SafeSwap.",
      uri: "http://localhost:8000",
      version: "1",
      chainId: 1,
      nonce: nonceA,
      issuedAt: "2026-06-22T00:00:00.000Z",
    });
    ok("message header names the domain",
      msg.startsWith("localhost:8000 wants you to sign in with your Ethereum account:"));
    ok("message contains the address line", msg.includes("\n" + ADDR + "\n"));
    ok("message has URI field", msg.includes("\nURI: http://localhost:8000"));
    ok("message has Version field", msg.includes("\nVersion: 1"));
    ok("message has Chain ID field", msg.includes("\nChain ID: 1"));
    ok("message has Nonce field", msg.includes("\nNonce: " + nonceA));
    ok("message has Issued At field",
      msg.includes("\nIssued At: 2026-06-22T00:00:00.000Z"));
    ok("utf8ToHex produces 0x hex", /^0x([0-9a-f]{2})+$/.test(utf8ToHex("hi")));
  }

  // ---- 2 + 3. signIn -> authed, account set, personal_sign call shape ----
  let firstNonce;
  {
    const store = makeStorage();
    const provider = makeProvider();
    const s = createSession({ store });

    ok("starts signed out", s.isAuthed() === false && s.getAccount() === null);

    const sess = await s.signIn({ address: ADDR, provider, chainId: 1 });
    ok("signIn -> isAuthed true", s.isAuthed() === true);
    ok("signIn -> getAccount set", s.getAccount() === ADDR);
    ok("signIn returns a session with a signature", sess.signature === "0xSIGNATURE");
    ok("session message has every EIP-4361 field",
      sess.message.includes("URI:") &&
      sess.message.includes("Version:") &&
      sess.message.includes("Chain ID:") &&
      sess.message.includes("Nonce:") &&
      sess.message.includes("Issued At:"));

    const call = provider.calls.find((c) => c.method === "personal_sign");
    ok("personal_sign was called", Boolean(call));
    ok("personal_sign params are [hexMessage, address]",
      call.params[0].startsWith("0x") && call.params[1] === ADDR);
    ok("signed hex decodes back to the SIWE message",
      Buffer.from(call.params[0].slice(2), "hex").toString("utf8") === sess.message);

    firstNonce = sess.nonce;
  }

  // ---- 2b. a fresh nonce on a brand-new signIn ---------------------------
  {
    const store = makeStorage();
    const provider = makeProvider();
    const s = createSession({ store });
    const sess = await s.signIn({ address: ADDR, provider, chainId: 1 });
    ok("each signIn gets a fresh nonce", sess.nonce !== firstNonce);
  }

  // ---- 4. signOut clears everything --------------------------------------
  {
    const store = makeStorage();
    const provider = makeProvider();
    const s = createSession({ store });
    await s.signIn({ address: ADDR, provider });
    s.signOut();
    ok("signOut -> isAuthed false", s.isAuthed() === false);
    ok("signOut -> getAccount null", s.getAccount() === null);
    ok("signOut -> getSession null", s.getSession() === null);
    ok("signOut cleared storage", store.getItem("safeswap.session.v1") === null);
  }

  // ---- 5. persistence: a new instance on the same storage loads it -------
  {
    const store = makeStorage();
    const provider = makeProvider();
    const s1 = createSession({ store });
    await s1.signIn({ address: ADDR, provider, chainId: 137 });
    ok("storage holds the session after signIn",
      store.getItem("safeswap.session.v1") !== null);

    const s2 = createSession({ store }); // simulates a page reload
    ok("reloaded instance is authed", s2.isAuthed() === true);
    ok("reloaded instance has the account", s2.getAccount() === ADDR);
    ok("reloaded instance preserved chainId", s2.getSession().chainId === 137);
    ok("getSession returns a copy (not internal ref)",
      s2.getSession() !== s2.getSession());
  }

  // ---- 6. a rejected signature leaves us signed out ----------------------
  {
    const store = makeStorage();
    const s = createSession({ store });
    await rejects("signIn rejects when wallet rejects",
      () => s.signIn({ address: ADDR, provider: makeRejectingProvider() }),
      "rejected");
    ok("still signed out after a rejected signIn", s.isAuthed() === false);
    ok("nothing persisted after a rejected signIn",
      store.getItem("safeswap.session.v1") === null);
  }

  // ---- input guards ------------------------------------------------------
  {
    const s = createSession({ store: makeStorage() });
    await rejects("signIn without address rejects",
      () => s.signIn({ provider: makeProvider() }), "address");
    await rejects("signIn without provider rejects",
      () => s.signIn({ address: ADDR }), "provider");
  }

  console.log("\n" + pass + " passed, " + fail + " failed");
  if (fail > 0) process.exit(1);
})();
