// Unit tests: src/helpers/assignments.js (AssignmentService).
// Stub: in-memory Firestore.

const {describe, test, beforeEach} = require("node:test");
const assert = require("node:assert/strict");
const {install, Timestamp} = require("../support/fakeFirestore");

const {db} = install();
const {
  getAssignmentsCollection,
  createAssignment,
  getAssignments,
  updateAssignment,
  deleteAssignment,
} = require("../../src/helpers/assignments");

beforeEach(() => db.reset());

describe("createAssignment", () => {
  test("applies defaults, trims text and stores dueAt as a Timestamp", async () => {
    const out = await createAssignment("u1", {
      title: "  Homework 1  ", courseId: 42, dueAt: "2026-12-20T18:00:00Z",
    });
    const stored = db.get(`users/u1/assignments/${out.id}`);
    assert.equal(stored.title, "Homework 1");
    assert.equal(stored.courseId, "42");
    assert.equal(stored.type, "assignment");
    assert.equal(stored.source, "manual");
    assert.equal(stored.status, "pending");
    assert.equal(stored.reviewStatus, "approved");
    assert.equal(stored.sourceUrl, null);
    assert.equal(stored.confidence, null);
    assert.equal(stored.userId, "u1");
    assert.ok(stored.dueAt instanceof Timestamp);
    assert.equal(stored.dueAt.toDate().toISOString(), "2026-12-20T18:00:00.000Z");
    assert.ok(stored.createdAt instanceof Timestamp);
    // The returned object echoes the client's dueAt string.
    assert.equal(out.dueAt, "2026-12-20T18:00:00Z");
  });

  test("an invalid or missing dueAt is stored as null", async () => {
    const a = await createAssignment("u1", {title: "A", dueAt: "not a date"});
    const b = await createAssignment("u1", {title: "B"});
    assert.equal(db.get(`users/u1/assignments/${a.id}`).dueAt, null);
    assert.equal(db.get(`users/u1/assignments/${b.id}`).dueAt, null);
  });

  test("uses the given id, so creating again overwrites", async () => {
    await createAssignment("u1", {id: "fixed", title: "First"});
    await createAssignment("u1", {id: "fixed", title: "Second", type: "quiz", confidence: 0.4});
    const all = await getAssignments("u1");
    assert.equal(all.length, 1);
    assert.equal(all[0].title, "Second");
    assert.equal(all[0].type, "quiz");
    assert.equal(all[0].confidence, 0.4);
  });

  test("a non-string title throws (callers must validate first)", async () => {
    await assert.rejects(() => createAssignment("u1", {}), TypeError);
  });
});

describe("read, update, delete", () => {
  test("getAssignments returns only that user's assignments, with ids", async () => {
    await createAssignment("u1", {id: "a", title: "Mine"});
    await createAssignment("u2", {id: "b", title: "Theirs"});
    const mine = await getAssignments("u1");
    assert.deepEqual(mine.map((a) => [a.id, a.title]), [["a", "Mine"]]);
    assert.deepEqual(await getAssignments("nobody"), []);
  });

  test("updateAssignment merges fields and refreshes updatedAt", async () => {
    await createAssignment("u1", {id: "a", title: "Old"});
    const before = db.get("users/u1/assignments/a").updatedAt;
    await new Promise((r) => setTimeout(r, 5));
    await updateAssignment("u1", "a", {status: "completed"});
    const after = db.get("users/u1/assignments/a");
    assert.equal(after.title, "Old");
    assert.equal(after.status, "completed");
    assert.ok(after.updatedAt.toMillis() > before.toMillis());
  });

  test("updateAssignment on a missing document rejects (NOT_FOUND)", async () => {
    await assert.rejects(() => updateAssignment("u1", "missing", {status: "x"}), /NOT_FOUND/);
  });

  test("deleteAssignment removes the document; deleting again is harmless", async () => {
    await createAssignment("u1", {id: "a", title: "Gone"});
    await deleteAssignment("u1", "a");
    assert.equal(db.get("users/u1/assignments/a"), undefined);
    await deleteAssignment("u1", "a");
  });

  test("the collection path is users/{uid}/assignments", () => {
    assert.equal(getAssignmentsCollection("abc").path, "users/abc/assignments");
  });
});
