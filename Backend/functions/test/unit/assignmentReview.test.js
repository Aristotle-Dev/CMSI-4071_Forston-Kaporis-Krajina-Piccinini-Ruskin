// Unit tests: src/helpers/assignmentReview.js (ReviewService).
// Stub: in-memory Firestore.

const {describe, test, beforeEach} = require("node:test");
const assert = require("node:assert/strict");
const {install, Timestamp} = require("../support/fakeFirestore");

const {db} = install();
const {
  REVIEW_STATUS,
  ReviewError,
  reviewStatusOf,
  isFinalized,
  serializeAssignment,
  saveImportedAssignments,
  getPendingReview,
  approveAssignment,
  rejectAssignment,
  diffSnapshot,
  normalizeEdits,
} = require("../../src/helpers/assignmentReview");

const ts = (iso) => Timestamp.fromDate(new Date(iso));
const doc = (id) => db.get(`users/u1/assignments/${id}`);
const item = (id, title, dueAt, extra = {}) => ({
  id, title, dueAt, courseId: 101, courseName: "CMSI 4071", type: "assignment", ...extra,
});

beforeEach(() => db.reset());

describe("pure helpers", () => {
  test("reviewStatusOf treats a missing status as approved (older manual items)", () => {
    assert.equal(reviewStatusOf({}), "approved");
    assert.equal(reviewStatusOf({reviewStatus: "rejected"}), "rejected");
  });

  test("isFinalized: approved, or approved with a change awaiting review", () => {
    assert.equal(isFinalized({reviewStatus: "approved"}), true);
    assert.equal(isFinalized({reviewStatus: "pending_review", reviewReason: "changed"}), true);
    assert.equal(isFinalized({reviewStatus: "pending_review", reviewReason: "new"}), false);
    assert.equal(isFinalized({reviewStatus: "rejected"}), false);
  });

  test("diffSnapshot reports only title and dueAt changes", () => {
    const prev = {title: "HW", dueAt: ts("2026-12-01T00:00:00Z")};
    assert.deepEqual(diffSnapshot(prev, {title: "HW", dueAt: ts("2026-12-01T00:00:00Z")}), {});
    assert.deepEqual(diffSnapshot(prev, {title: "HW 2", dueAt: prev.dueAt}), {title: "HW 2"});
    const moved = diffSnapshot(prev, {title: "HW", dueAt: null});
    assert.deepEqual(Object.keys(moved), ["dueAt"]);
    assert.equal(moved.dueAt, null);
    assert.deepEqual(diffSnapshot(null, {title: "X", dueAt: null}), {title: "X", dueAt: null});
  });

  test("serializeAssignment turns Timestamps (also nested) into ISO strings", () => {
    const out = serializeAssignment("a1", {
      title: "HW",
      dueAt: ts("2026-12-01T08:00:00Z"),
      createdAt: ts("2026-11-01T00:00:00Z"),
      pendingChanges: {dueAt: ts("2026-12-02T08:00:00Z")},
      brightspaceSnapshot: {title: "HW", dueAt: null},
    });
    assert.equal(out.id, "a1");
    assert.equal(out.reviewStatus, "approved");
    assert.equal(out.dueAt, "2026-12-01T08:00:00.000Z");
    assert.equal(out.createdAt, "2026-11-01T00:00:00.000Z");
    assert.equal(out.pendingChanges.dueAt, "2026-12-02T08:00:00.000Z");
    assert.equal(out.brightspaceSnapshot.dueAt, null);
  });

  test("normalizeEdits accepts the editable fields", () => {
    assert.deepEqual(normalizeEdits(undefined), {updates: {}});
    const {updates} = normalizeEdits({
      title: "  New  ", dueAt: "2026-12-05T10:00:00Z", type: "quiz", courseId: 7, courseName: null,
    });
    assert.equal(updates.title, "New");
    assert.ok(updates.dueAt instanceof Timestamp);
    assert.equal(updates.type, "quiz");
    assert.equal(updates.courseId, "7");
    assert.equal(updates.courseName, null);
    assert.deepEqual(normalizeEdits({dueAt: null}), {updates: {dueAt: null}});
  });

  test("normalizeEdits rejects bad input with a message", () => {
    const cases = [
      [[], /must be an object/],
      ["x", /must be an object/],
      [{reviewStatus: "approved"}, /cannot be edited: reviewStatus/],
      [{userId: "other"}, /cannot be edited/],
      [{title: "   "}, /non-empty string/],
      [{title: 5}, /non-empty string/],
      [{dueAt: "someday"}, /valid date/],
    ];
    for (const [edits, message] of cases) assert.match(normalizeEdits(edits).error, message);
  });
});

describe("saveImportedAssignments", () => {
  test("new items go to the review queue as pending_review / new", async () => {
    const counts = await saveImportedAssignments("u1", [
      item("bs_1", "  Lab 1 ", "2026-12-01T08:00:00Z", {source: "brightspace", confidence: 0.9}),
      item("bs_2", "", null),
    ]);
    assert.deepEqual(counts, {created: 2, changed: 0, refreshed: 0, unchanged: 0, skippedRejected: 0});
    const a = doc("bs_1");
    assert.equal(a.title, "Lab 1");
    assert.equal(a.reviewStatus, "pending_review");
    assert.equal(a.reviewReason, "new");
    assert.equal(a.courseId, "101");
    assert.equal(a.status, "pending");
    assert.equal(a.confidence, 0.9);
    assert.equal(a.userId, "u1");
    assert.equal(a.brightspaceSnapshot.title, "Lab 1");
    assert.equal(doc("bs_2").title, "Untitled");
    assert.equal(doc("bs_2").dueAt, null);
  });

  test("re-importing the same values only refreshes metadata", async () => {
    await saveImportedAssignments("u1", [item("bs_1", "Lab", "2026-12-01T08:00:00Z")]);
    const counts = await saveImportedAssignments("u1", [
      item("bs_1", "Lab", "2026-12-01T08:00:00Z", {courseName: "Renamed course"}),
    ]);
    assert.equal(counts.unchanged, 1);
    assert.equal(doc("bs_1").courseName, "Renamed course");
    assert.equal(doc("bs_1").reviewReason, "new");
  });

  test("a change to an item not yet reviewed updates it in place", async () => {
    await saveImportedAssignments("u1", [item("bs_1", "Lab", "2026-12-01T08:00:00Z")]);
    const counts = await saveImportedAssignments("u1", [item("bs_1", "Lab (updated)", "2026-12-01T08:00:00Z")]);
    assert.equal(counts.refreshed, 1);
    assert.equal(doc("bs_1").title, "Lab (updated)");
    assert.equal(doc("bs_1").reviewReason, "new");
  });

  test("a change to an approved item is queued; approved values stay", async () => {
    await saveImportedAssignments("u1", [item("bs_1", "Lab", "2026-12-01T08:00:00Z")]);
    await approveAssignment("u1", "bs_1");
    const counts = await saveImportedAssignments("u1", [item("bs_1", "Lab", "2026-12-03T08:00:00Z")]);
    assert.equal(counts.changed, 1);
    const a = doc("bs_1");
    assert.equal(a.reviewStatus, "pending_review");
    assert.equal(a.reviewReason, "changed");
    assert.equal(a.dueAt.toDate().toISOString(), "2026-12-01T08:00:00.000Z");
    assert.equal(a.pendingChanges.dueAt.toDate().toISOString(), "2026-12-03T08:00:00.000Z");
    assert.equal(isFinalized(a), true);
  });

  test("rejected items stay rejected but remember the latest values", async () => {
    await saveImportedAssignments("u1", [item("bs_1", "Lab", null)]);
    await rejectAssignment("u1", "bs_1");
    const counts = await saveImportedAssignments("u1", [item("bs_1", "Lab v2", null)]);
    assert.equal(counts.skippedRejected, 1);
    assert.equal(doc("bs_1").reviewStatus, "rejected");
    assert.equal(doc("bs_1").title, "Lab");
    assert.equal(doc("bs_1").brightspaceSnapshot.title, "Lab v2");
  });

  test("duplicate ids in one import are written once (last wins)", async () => {
    const counts = await saveImportedAssignments("u1", [item("x", "First", null), item("x", "Second", null)]);
    assert.equal(counts.created, 1);
    assert.equal(doc("x").title, "Second");
  });

  test("an empty import writes nothing", async () => {
    const counts = await saveImportedAssignments("u1", []);
    assert.equal(counts.created + counts.unchanged, 0);
    assert.deepEqual(db.dump(), {});
  });
});

describe("review queue: list, approve, reject", () => {
  beforeEach(async () => {
    await saveImportedAssignments("u1", [
      item("late", "Late", "2026-12-10T08:00:00Z"),
      item("early", "Early", "2026-12-02T08:00:00Z"),
      item("undated", "Undated", null),
      item("other", "Other course", "2026-12-01T08:00:00Z", {courseId: 202}),
    ]);
  });

  test("getPendingReview sorts by due date (undated last) and filters by course", async () => {
    const all = await getPendingReview("u1");
    assert.deepEqual(all.map((a) => a.id), ["other", "early", "late", "undated"]);
    const course = await getPendingReview("u1", "101");
    assert.deepEqual(course.map((a) => a.id), ["early", "late", "undated"]);
    assert.deepEqual(await getPendingReview("u2"), []);
  });

  test("approve applies edits and returns the serialized assignment", async () => {
    const out = await approveAssignment("u1", "early", {title: "Early (edited)", dueAt: null});
    assert.equal(out.reviewStatus, "approved");
    assert.equal(out.title, "Early (edited)");
    assert.equal(out.dueAt, null);
    assert.equal(typeof out.reviewedAt, "string");
    const stored = doc("early");
    assert.equal(stored.reviewStatus, "approved");
    assert.equal(stored.reviewReason, null);
    assert.equal(stored.title, "Early (edited)");
  });

  test("approving a queued change applies the new values", async () => {
    await approveAssignment("u1", "late");
    await saveImportedAssignments("u1", [item("late", "Late (moved)", "2026-12-12T08:00:00Z")]);
    await approveAssignment("u1", "late");
    const stored = doc("late");
    assert.equal(stored.title, "Late (moved)");
    assert.equal(stored.dueAt.toDate().toISOString(), "2026-12-12T08:00:00.000Z");
    assert.equal(stored.pendingChanges, null);
  });

  test("rejecting a queued change keeps the approved item", async () => {
    await approveAssignment("u1", "late");
    await saveImportedAssignments("u1", [item("late", "Late (moved)", "2026-12-12T08:00:00Z")]);
    assert.deepEqual(await rejectAssignment("u1", "late"), {id: "late", reviewStatus: "approved"});
    assert.equal(doc("late").title, "Late");
  });

  test("rejecting a new item marks it rejected", async () => {
    assert.deepEqual(await rejectAssignment("u1", "early"), {id: "early", reviewStatus: "rejected"});
    assert.equal(isFinalized(doc("early")), false);
  });

  test("errors: 404 for unknown, 409 when not pending, 400 for bad edits", async () => {
    const expectStatus = (status) => (err) => err instanceof ReviewError && err.status === status;
    await assert.rejects(() => approveAssignment("u1", "missing"), expectStatus(404));
    await assert.rejects(() => rejectAssignment("u1", "missing"), expectStatus(404));
    await approveAssignment("u1", "early");
    await assert.rejects(() => approveAssignment("u1", "early"), expectStatus(409));
    await assert.rejects(() => rejectAssignment("u1", "early"), expectStatus(409));
    await assert.rejects(() => approveAssignment("u1", "late", {status: "done"}), expectStatus(400));
    assert.equal(doc("late").reviewStatus, REVIEW_STATUS.PENDING, "failed approval changes nothing");
  });
});
