// Integration: review routes/handlers + ReviewService + AssignmentService +
// Firestore, through index.js `api`. Imported items are seeded with the
// real saveImportedAssignments. Stubs: Firebase Auth and Firestore.

const {describe, test, before, after, beforeEach} = require("node:test");
const assert = require("node:assert/strict");
const {startApi} = require("../support/harness");

let api;
let saveImportedAssignments;
before(async () => {
  api = await startApi();
  await api.fakes.auth.addUser("token-ada", {uid: "ada"});
  ({saveImportedAssignments} = require("../../src/helpers/assignmentReview"));
});
after(() => api.close());

const post = (path, json) => api.request("POST", path, {token: "token-ada", json});
const stored = (id) => api.fakes.db.get(`users/ada/assignments/${id}`);

beforeEach(async () => {
  await api.fakes.db.reset();
  await saveImportedAssignments("ada", [
    {id: "bs_1", title: "Lab 1", dueAt: "2026-12-05T07:59:00Z", courseId: 101, type: "assignment"},
    {id: "bs_2", title: "Quiz 1", dueAt: "2026-12-06T07:59:00Z", courseId: 101, type: "quiz"},
    {id: "bs_3", title: "Lab 2", dueAt: "2026-12-12T07:59:00Z", courseId: 101, type: "assignment"},
  ]);
});

test("the queue lists pending imports; they are hidden from the dashboard until approved", async () => {
  const queue = await post("/assignments/review", {});
  assert.equal(queue.status, 200);
  assert.deepEqual(queue.data.assignments.map((a) => a.id), ["bs_1", "bs_2", "bs_3"]);
  assert.equal(queue.data.assignments[0].reviewStatus, "pending_review");
  assert.deepEqual((await post("/assignments/read", {})).data.assignments, []);
});

describe("approve", () => {
  test("one item with edits (200)", async () => {
    const res = await post("/assignments/review/approve", {id: "bs_1", edits: {title: "Lab 1 (final)"}});
    assert.equal(res.status, 200);
    assert.equal(res.data.approved[0].title, "Lab 1 (final)");
    assert.deepEqual(res.data.failed, []);
    const dashboard = (await post("/assignments/read", {})).data.assignments;
    assert.deepEqual(dashboard.map((a) => a.title), ["Lab 1 (final)"]);
  });

  test("several at once (200), then the queue is empty", async () => {
    const res = await post("/assignments/review/approve", {ids: ["bs_1", "bs_2", "bs_3", "bs_1"]});
    assert.equal(res.status, 200);
    assert.equal(res.data.approved.length, 3, "duplicate ids are approved once");
    assert.deepEqual((await post("/assignments/review", {})).data.assignments, []);
  });

  test("a mix of good and bad ids gives 207 with per-item errors", async () => {
    await post("/assignments/review/approve", {id: "bs_3"});
    const res = await post("/assignments/review/approve", {ids: ["bs_1", "missing", "bs_3"]});
    assert.equal(res.status, 207);
    assert.deepEqual(res.data.approved.map((a) => a.id), ["bs_1"]);
    assert.deepEqual(res.data.failed, [
      {id: "missing", status: 404, error: "Assignment not found"},
      {id: "bs_3", status: 409, error: "Assignment is not awaiting review"},
    ]);
  });

  test("a single failure uses that item's status (404 / 409)", async () => {
    const missing = await post("/assignments/review/approve", {id: "missing"});
    assert.equal(missing.status, 404);
    assert.deepEqual(missing.data, {error: "Assignment not found", id: "missing"});
    await post("/assignments/review/approve", {id: "bs_1"});
    assert.equal((await post("/assignments/review/approve", {id: "bs_1"})).status, 409);
  });

  test("bad edits are a 400 and change nothing", async () => {
    const res = await post("/assignments/review/approve", {id: "bs_1", edits: {dueAt: "whenever"}});
    assert.equal(res.status, 400);
    assert.equal((await stored("bs_1")).reviewStatus, "pending_review");
  });
});

describe("reject", () => {
  test("a rejected import stays hidden and a re-sync does not bring it back", async () => {
    const res = await post("/assignments/review/reject", {ids: ["bs_2"]});
    assert.equal(res.status, 200);
    assert.deepEqual(res.data.rejected, [{id: "bs_2", reviewStatus: "rejected"}]);
    await saveImportedAssignments("ada", [{id: "bs_2", title: "Quiz 1 (moved)", dueAt: "2026-12-07T07:59:00Z"}]);
    const queue = (await post("/assignments/review", {})).data.assignments.map((a) => a.id);
    assert.ok(!queue.includes("bs_2"));
  });

  test("rejecting a change keeps the approved values on the dashboard", async () => {
    await post("/assignments/review/approve", {id: "bs_1"});
    await saveImportedAssignments("ada", [{id: "bs_1", title: "Lab 1", dueAt: "2026-12-09T07:59:00Z", courseId: 101}]);
    const queue = (await post("/assignments/review", {})).data.assignments;
    const change = queue.find((a) => a.id === "bs_1");
    assert.equal(change.reviewReason, "changed");
    assert.equal(change.pendingChanges.dueAt, "2026-12-09T07:59:00.000Z");
    // While the change waits, the dashboard keeps the approved date.
    const before = (await post("/assignments/read", {})).data.assignments[0];
    assert.equal(before.dueAt, "2026-12-05T07:59:00.000Z");

    await post("/assignments/review/reject", {id: "bs_1"});
    const after = (await post("/assignments/read", {})).data.assignments[0];
    assert.equal(after.dueAt, "2026-12-05T07:59:00.000Z");
    assert.equal(after.reviewStatus, "approved");
  });
});

describe("request validation (400)", () => {
  const cases = [
    ["no id", {}],
    ["empty ids", {ids: []}],
    ["ids not an array", {ids: "bs_1"}],
    ["blank id", {ids: ["  "]}],
    ["id with a slash", {ids: ["../other"]}],
    ["non-string id", {ids: [5]}],
    ["more than 100 ids", {ids: Array.from({length: 101}, (_, i) => `id${i}`)}],
  ];
  for (const [name, body] of cases) {
    test(`approve and reject refuse ${name}`, async () => {
      assert.equal((await post("/assignments/review/approve", body)).status, 400);
      assert.equal((await post("/assignments/review/reject", body)).status, 400);
    });
  }

  test("edits only with a single id", async () => {
    const res = await post("/assignments/review/approve", {ids: ["bs_1", "bs_2"], edits: {title: "x"}});
    assert.equal(res.status, 400);
    assert.match(res.data.error, /single assignment/);
  });
});
