// Unit tests: src/helpers/brightspaceTokens.js (TokenStore).
// Stub: in-memory Firestore. Real AES-GCM encryption with a test key.

const {describe, test, beforeEach} = require("node:test");
const assert = require("node:assert/strict");
const {install} = require("../support/fakeFirestore");

const {db} = install();
const tokens = require("../../src/helpers/brightspaceTokens");
const {encrypt, decrypt} = require("../../src/helpers/crypto");

const TOKENS = "users/u1/brightspaceAuth/tokens";
const PENDING = "users/u1/brightspaceAuth/pending";

beforeEach(() => db.reset());

describe("pending OAuth state", () => {
  test("is single-use", async () => {
    await tokens.savePendingAuth("u1", "verifier", "state123");
    const first = await tokens.consumePendingAuth("u1");
    assert.equal(first.codeVerifier, "verifier");
    assert.equal(first.state, "state123");
    assert.equal(await tokens.consumePendingAuth("u1"), null);
  });
});

describe("stored tokens", () => {
  test("the refresh token is stored encrypted, never in plain text", async () => {
    await tokens.saveTokens("u1", "refresh-abc");
    const stored = db.get(TOKENS);
    assert.ok(!JSON.stringify(stored).includes("refresh-abc"));
    assert.equal(decrypt(stored.encryptedRefreshToken), "refresh-abc");
    assert.equal(await tokens.getRefreshToken("u1"), "refresh-abc");
    assert.equal(await tokens.isConnected("u1"), true);
  });

  test("an unknown user is not connected", async () => {
    assert.equal(await tokens.isConnected("u1"), false);
    assert.equal(await tokens.getRefreshToken("u1"), null);
    assert.deepEqual(await tokens.getAccessTokenOrClaim("u1"), {state: "disconnected"});
  });

  test("clearBrightspaceData deletes the tokens and the pending state", async () => {
    await tokens.saveTokens("u1", "r");
    await tokens.savePendingAuth("u1", "v", "s");
    db.seed("users/u1", {displayName: "Ada"});
    await tokens.clearBrightspaceData("u1");
    assert.deepEqual(Object.keys(db.dump()), ["users/u1"]);
    assert.equal(await tokens.isConnected("u1"), false);
  });
});

describe("access token cache and refresh lock", () => {
  beforeEach(() => tokens.saveTokens("u1", "refresh-1"));

  test("with no cached access token, the caller claims the refresh", async () => {
    const result = await tokens.getAccessTokenOrClaim("u1");
    assert.equal(result.state, "claimed");
    assert.equal(result.refreshToken, "refresh-1");
    assert.ok(db.get(TOKENS).refreshLock.expiresAt > Date.now());
    // A second caller sees the lock and waits.
    assert.deepEqual(await tokens.getAccessTokenOrClaim("u1"), {state: "busy"});
  });

  test("saving the refreshed tokens caches the access token and releases the lock", async () => {
    const {claim} = await tokens.getAccessTokenOrClaim("u1");
    const saved = await tokens.saveRefreshedTokens("u1", claim,
        {accessToken: "access-1", refreshToken: "refresh-2", expiresIn: 3600});
    assert.equal(saved, true);
    const stored = db.get(TOKENS);
    assert.equal(stored.refreshLock, null);
    assert.equal(decrypt(stored.encryptedRefreshToken), "refresh-2");
    assert.deepEqual(await tokens.getAccessTokenOrClaim("u1"), {state: "cached", accessToken: "access-1"});
  });

  test("a token about to expire (within 2 minutes) is not used", async () => {
    const {claim} = await tokens.getAccessTokenOrClaim("u1");
    await tokens.saveRefreshedTokens("u1", claim, {accessToken: "short", expiresIn: 60});
    assert.equal((await tokens.getAccessTokenOrClaim("u1")).state, "claimed");
  });

  test("a stale claim (the user reconnected meanwhile) does not overwrite tokens", async () => {
    const {claim} = await tokens.getAccessTokenOrClaim("u1");
    await tokens.saveTokens("u1", "refresh-new");
    const saved = await tokens.saveRefreshedTokens("u1", claim, {accessToken: "a", expiresIn: 3600});
    assert.equal(saved, false);
    assert.equal(await tokens.getRefreshToken("u1"), "refresh-new");
  });

  test("releaseRefreshClaim frees only its own lock", async () => {
    const {claim} = await tokens.getAccessTokenOrClaim("u1");
    await tokens.releaseRefreshClaim("u1", {lockId: "someone-else"});
    assert.notEqual(db.get(TOKENS).refreshLock, null);
    await tokens.releaseRefreshClaim("u1", claim);
    assert.equal(db.get(TOKENS).refreshLock, null);
  });

  test("an abandoned lock (expired) can be claimed again", async () => {
    await db.doc(TOKENS).update({refreshLock: {id: "crashed", expiresAt: Date.now() - 1}});
    assert.equal((await tokens.getAccessTokenOrClaim("u1")).state, "claimed");
  });

  test("discardAccessToken drops only the matching cached token", async () => {
    await db.doc(TOKENS).update({encryptedAccessToken: encrypt("access-1"), accessTokenExpiresAt: Date.now() + 3600e3});
    await tokens.discardAccessToken("u1", "other");
    assert.equal((await tokens.getAccessTokenOrClaim("u1")).state, "cached");
    await tokens.discardAccessToken("u1", "access-1");
    assert.equal(db.get(TOKENS).encryptedAccessToken, null);
  });

  test("savePendingAuth does not touch the stored tokens", async () => {
    await tokens.savePendingAuth("u1", "v", "s");
    assert.ok(db.get(PENDING));
    assert.equal(await tokens.isConnected("u1"), true);
  });
});
