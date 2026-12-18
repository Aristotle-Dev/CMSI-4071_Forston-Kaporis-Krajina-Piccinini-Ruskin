// Unit tests: src/helpers/users.js (UserService).
// Stub: in-memory Firestore.

const {test, beforeEach} = require("node:test");
const assert = require("node:assert/strict");
const {install} = require("../support/fakeFirestore");

const {db} = install();
const {syncUserProfile, getUserProfile, updateBrightspaceUrl} = require("../../src/helpers/users");

beforeEach(() => db.reset());

test("syncUserProfile creates a profile the first time", async () => {
  const {isNew, profile} = await syncUserProfile({uid: "u1", displayName: "Ada", email: "ada@lmu.edu"});
  assert.equal(isNew, true);
  assert.equal(profile.uid, "u1");
  assert.equal(profile.displayName, "Ada");
  assert.equal(profile.brightspaceIcsUrl, null);
  assert.ok(!isNaN(Date.parse(profile.createdAt)));
  assert.equal(db.get("users/u1").email, "ada@lmu.edu");
});

test("syncUserProfile returns the stored profile afterwards without changing it", async () => {
  await syncUserProfile({uid: "u1", displayName: "Ada", email: "ada@lmu.edu"});
  const {isNew, profile} = await syncUserProfile({uid: "u1", displayName: "Other", email: "x@y.z"});
  assert.equal(isNew, false);
  assert.equal(profile.displayName, "Ada");
  assert.equal(db.get("users/u1").email, "ada@lmu.edu");
});

test("missing name and email default to null", async () => {
  const {profile} = await syncUserProfile({uid: "u2"});
  assert.equal(profile.displayName, null);
  assert.equal(profile.email, null);
});

test("getUserProfile returns null for an unknown user", async () => {
  assert.equal(await getUserProfile("nobody"), null);
  await syncUserProfile({uid: "u1", displayName: "Ada"});
  assert.equal((await getUserProfile("u1")).displayName, "Ada");
});

test("updateBrightspaceUrl trims, merges and clears", async () => {
  await syncUserProfile({uid: "u1", displayName: "Ada"});
  await updateBrightspaceUrl("u1", "  https://brightspace.lmu.edu/cal.ics  ");
  assert.equal(db.get("users/u1").brightspaceIcsUrl, "https://brightspace.lmu.edu/cal.ics");
  assert.equal(db.get("users/u1").displayName, "Ada");
  await updateBrightspaceUrl("u1", "");
  assert.equal(db.get("users/u1").brightspaceIcsUrl, null);
  // Works for a user with no profile yet (merge creates the document).
  await updateBrightspaceUrl("u3", "https://x.test/a.ics");
  assert.equal(db.get("users/u3").brightspaceIcsUrl, "https://x.test/a.ics");
});
