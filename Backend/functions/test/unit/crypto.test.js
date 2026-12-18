// Unit tests: src/helpers/crypto.js (PKCE, OAuth state, token encryption).
// Stub: the TOKEN_ENCRYPTION_KEY secret is supplied through process.env.

const {describe, test, afterEach} = require("node:test");
const assert = require("node:assert/strict");
const {install, TEST_ENV} = require("../support/fakeFirestore");

install();
const {
  generateCodeVerifier,
  generateCodeChallenge,
  generateState,
  encrypt,
  decrypt,
} = require("../../src/helpers/crypto");

describe("PKCE and state", () => {
  test("code challenge matches the RFC 7636 appendix B example", () => {
    assert.equal(
        generateCodeChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
        "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });

  test("code verifiers are 43 base64url characters and unique", () => {
    const a = generateCodeVerifier();
    const b = generateCodeVerifier();
    assert.match(a, /^[A-Za-z0-9_-]{43}$/);
    assert.notEqual(a, b);
  });

  test("state is 32 lowercase hex characters and unique", () => {
    const states = new Set(Array.from({length: 50}, generateState));
    assert.equal(states.size, 50);
    for (const s of states) assert.match(s, /^[0-9a-f]{32}$/);
  });
});

describe("encrypt / decrypt", () => {
  afterEach(() => {
    process.env.TOKEN_ENCRYPTION_KEY = TEST_ENV.TOKEN_ENCRYPTION_KEY;
  });

  test("round-trips text, including Unicode", () => {
    for (const text of ["refresh-token-123", "ünïcødé ✓", "x".repeat(5000)]) {
      assert.equal(decrypt(encrypt(text)), text);
    }
  });

  test("payload is iv:tag:ciphertext, with a fresh IV each time", () => {
    const a = encrypt("same");
    const b = encrypt("same");
    assert.match(a, /^[0-9a-f]{24}:[0-9a-f]{32}:[0-9a-f]+$/);
    assert.notEqual(a, b);
    assert.ok(!a.includes("same"));
  });

  test("tampered ciphertext or tag fails authentication", () => {
    const [iv, tag, data] = encrypt("secret").split(":");
    const flip = (hex) => (hex[0] === "0" ? "1" : "0") + hex.slice(1);
    assert.throws(() => decrypt(`${iv}:${tag}:${flip(data)}`));
    assert.throws(() => decrypt(`${iv}:${flip(tag)}:${data}`));
  });

  test("malformed payloads are rejected", () => {
    for (const bad of ["", "abc", "a:b", "::"]) {
      assert.throws(() => decrypt(bad), /Malformed encrypted payload/);
    }
  });

  test("a different key cannot decrypt", () => {
    const payload = encrypt("secret");
    process.env.TOKEN_ENCRYPTION_KEY = "f".repeat(64);
    assert.throws(() => decrypt(payload));
  });

  test("missing or badly formed keys are refused", () => {
    for (const key of ["", "abc", "g".repeat(64), "a".repeat(63)]) {
      process.env.TOKEN_ENCRYPTION_KEY = key;
      assert.throws(() => encrypt("x"), /64-character hex/);
    }
  });
});
