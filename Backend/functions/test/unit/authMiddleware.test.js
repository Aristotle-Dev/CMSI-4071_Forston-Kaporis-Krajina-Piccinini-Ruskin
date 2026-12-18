// Unit tests: src/middleware/auth.js (AuthGuard).
// Stub: Firebase Auth verifyIdToken (FakeAuth). Driver: fake req/res/next.

const {test} = require("node:test");
const assert = require("node:assert/strict");
const {install} = require("../support/fakeFirestore");

const {auth} = install();
const {authenticate} = require("../../src/middleware/auth");

auth.addUser("good-token", {uid: "u1", email: "student@lmu.edu"});

async function run(authorization) {
  const req = {headers: authorization === undefined ? {} : {authorization}};
  const res = {
    status(code) {
      this.code = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
  let nextCalled = false;
  await authenticate(req, res, () => {
    nextCalled = true;
  });
  return {req, res, nextCalled};
}

test("a valid Bearer token sets req.user and calls next", async () => {
  const {req, res, nextCalled} = await run("Bearer good-token");
  assert.equal(nextCalled, true);
  assert.equal(res.code, undefined);
  assert.equal(req.user.uid, "u1");
  assert.equal(req.user.email, "student@lmu.edu");
});

test("missing, non-Bearer and empty headers get 401 without verifying", async () => {
  for (const header of [undefined, "", "Basic abc", "bearer good-token", "Token good-token"]) {
    const {res, nextCalled} = await run(header);
    assert.equal(nextCalled, false, `header ${header}`);
    assert.equal(res.code, 401);
    assert.deepEqual(res.body, {error: "Unauthorized"});
  }
});

test("an invalid or expired token gets 401", async () => {
  for (const header of ["Bearer wrong-token", "Bearer ", "Bearer good-token-extra"]) {
    const {req, res, nextCalled} = await run(header);
    assert.equal(nextCalled, false);
    assert.equal(res.code, 401);
    assert.equal(req.user, undefined);
  }
});
