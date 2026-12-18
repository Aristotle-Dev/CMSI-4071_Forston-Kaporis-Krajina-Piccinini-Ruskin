// Integration: AuthGuard + user routes/handlers + UserService + Firestore,
// through index.js `api`. Stubs: Firebase Auth and Firestore (in memory).

const {test, before, after, beforeEach} = require("node:test");
const assert = require("node:assert/strict");
const {startApi, usingEmulator} = require("../support/harness");

let api;
before(async () => {
  api = await startApi();
  await api.fakes.auth.addUser("token-ada", {uid: "ada", email: "ada@lmu.edu", name: "Ada L."});
});
after(() => api.close());
beforeEach(() => api.fakes.db.reset());

const call = (method, path, json) => api.request(method, path, {token: "token-ada", json});

test("every user route needs a valid token", async () => {
  for (const [method, path] of [["POST", "/users/login"], ["GET", "/users/profile"],
    ["POST", "/users/profile"], ["POST", "/users/brightspace-url"]]) {
    assert.equal((await api.request(method, path)).status, 401, path);
  }
});

test("first login creates the profile from the token (201); later logins return it (200)", async () => {
  assert.equal((await call("GET", "/users/profile")).status, 404);

  const first = await call("POST", "/users/login", {});
  assert.equal(first.status, 201);
  assert.equal(first.data.message, "User profile created");
  assert.equal(first.data.user.displayName, "Ada L.");
  assert.equal(first.data.user.email, "ada@lmu.edu");

  const again = await call("POST", "/users/login", {displayName: "Changed"});
  assert.equal(again.status, 200);
  assert.equal(again.data.user.displayName, "Ada L.");

  const profile = await call("GET", "/users/profile");
  assert.equal(profile.status, 200);
  assert.equal(profile.data.user.uid, "ada");
  assert.equal(typeof profile.data.user.createdAt, "object"); // Firestore Timestamp, serialized
});

test("the body's name and email are used for a new profile", async () => {
  const res = await call("POST", "/users/profile", {displayName: "Ada", email: "other@lmu.edu"});
  assert.equal(res.status, 201);
  assert.equal((await api.fakes.db.get("users/ada")).email, "other@lmu.edu");
});

test("brightspace-url validates and saves the calendar URL", async () => {
  for (const body of [{}, {brightspaceIcsUrl: ""}, {brightspaceIcsUrl: 7}]) {
    assert.equal((await call("POST", "/users/brightspace-url", body)).status, 400);
  }
  const res = await call("POST", "/users/brightspace-url", {brightspaceIcsUrl: " https://lmu.test/cal.ics "});
  assert.equal(res.status, 200);
  assert.equal((await api.fakes.db.get("users/ada")).brightspaceIcsUrl, "https://lmu.test/cal.ics");
});

const outageOptions = {skip: usingEmulator && "outages are simulated only by the in-memory stub"};
test("a Firestore outage is reported as 500 without details", outageOptions, async () => {
  api.fakes.db.failWritesTo = () => true;
  const res = await call("POST", "/users/login", {});
  assert.equal(res.status, 500);
  assert.deepEqual(res.data, {error: "Failed to sync user profile"});
});
