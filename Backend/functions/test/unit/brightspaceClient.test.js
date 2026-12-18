// Unit tests: src/helpers/brightspaceClient.js (OAuth client).
// Stubs: secrets/env, global fetch (D2L token endpoint), in-memory Firestore
// (audit log).

const {describe, test, afterEach} = require("node:test");
const assert = require("node:assert/strict");
const {install, TEST_ENV} = require("../support/fakeFirestore");
const {stubFetch, jsonResponse} = require("../support/harness");

install();
const client = require("../../src/helpers/brightspaceClient");

let fetchStub;
afterEach(() => {
  fetchStub?.restore();
  Object.assign(process.env, TEST_ENV);
});

describe("configuration", () => {
  test("getConfig strips trailing slashes from the base URL", () => {
    process.env.BRIGHTSPACE_BASE_URL = "https://brightspace.example.edu///";
    const config = client.getConfig();
    assert.equal(config.baseUrl, "https://brightspace.example.edu");
    assert.equal(config.tokenUrl, "https://auth.brightspace.com/core/connect/token");
  });

  test("each missing setting is named in the error", () => {
    for (const [env, key] of [
      ["BRIGHTSPACE_CLIENT_ID", "clientId"],
      ["BRIGHTSPACE_SECRET", "clientSecret"],
      ["BRIGHTSPACE_BASE_URL", "baseUrl"],
      ["BRIGHTSPACE_REDIRECT_URI", "redirectUri"],
      ["BRIGHTSPACE_SCOPES", "scopes"],
    ]) {
      process.env[env] = "";
      assert.throws(() => client.getConfig(), new RegExp(`Missing required configuration.*${key}`));
      process.env[env] = TEST_ENV[env];
    }
  });

  test("the test-site login URL is offered only for lmutest", () => {
    assert.equal(client.getTestLoginUrl(), null);
    process.env.BRIGHTSPACE_BASE_URL = "https://lmutest.brightspace.com";
    assert.equal(client.getTestLoginUrl(), "https://lmutest.brightspace.com/d2l/login?noredirect=1");
  });
});

test("buildAuthorizeUrl includes PKCE S256, state, scopes and redirect", () => {
  const url = new URL(client.buildAuthorizeUrl("state-1", "challenge-1"));
  assert.equal(url.origin + url.pathname, "https://auth.brightspace.com/oauth2/auth");
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    response_type: "code",
    client_id: TEST_ENV.BRIGHTSPACE_CLIENT_ID,
    redirect_uri: TEST_ENV.BRIGHTSPACE_REDIRECT_URI,
    state: "state-1",
    scope: TEST_ENV.BRIGHTSPACE_SCOPES,
    code_challenge: "challenge-1",
    code_challenge_method: "S256",
  });
});

describe("token endpoint", () => {
  const basic = "Basic " + Buffer.from(`${TEST_ENV.BRIGHTSPACE_CLIENT_ID}:${TEST_ENV.BRIGHTSPACE_SECRET}`).toString("base64");

  test("exchangeCodeForTokens posts the code and verifier with client auth", async () => {
    fetchStub = stubFetch([["https://auth.brightspace.com/", () =>
      ({access_token: "at", refresh_token: "rt", expires_in: 3600})]]);
    const out = await client.exchangeCodeForTokens("code-1", "verifier-1", "u1");
    assert.deepEqual(out, {accessToken: "at", refreshToken: "rt", expiresIn: 3600});
    const {init} = fetchStub.calls[0];
    assert.equal(init.method, "POST");
    assert.equal(init.headers.Authorization, basic);
    assert.deepEqual(Object.fromEntries(new URLSearchParams(init.body)), {
      grant_type: "authorization_code", code: "code-1",
      redirect_uri: TEST_ENV.BRIGHTSPACE_REDIRECT_URI, code_verifier: "verifier-1",
    });
  });

  test("a failed exchange throws with the status", async () => {
    fetchStub = stubFetch([["https://auth.brightspace.com/", () => jsonResponse({error: "invalid_grant"}, 400)]]);
    await assert.rejects(() => client.exchangeCodeForTokens("bad", "v", "u1"), /Token exchange failed \(400\)/);
  });

  test("refreshAccessToken returns null when the refresh token was not rotated", async () => {
    fetchStub = stubFetch([["https://auth.brightspace.com/", () => ({access_token: "at2", expires_in: 3600})]]);
    const out = await client.refreshAccessToken("rt", "u1");
    assert.deepEqual(out, {accessToken: "at2", refreshToken: null, expiresIn: 3600});
    assert.equal(new URLSearchParams(fetchStub.calls[0].init.body).get("grant_type"), "refresh_token");
  });

  test("a failed refresh carries err.status so callers can tell revoked from outage", async () => {
    fetchStub = stubFetch([["https://auth.brightspace.com/", () => jsonResponse({error: "invalid_grant"}, 400)]]);
    await assert.rejects(() => client.refreshAccessToken("rt", "u1"), (err) => err.status === 400);
  });
});
