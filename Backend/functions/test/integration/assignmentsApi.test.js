// Integration: AuthGuard + assignment routes/handlers + AssignmentService +
// Firestore, through the deployed entry point (index.js `api`).
// Stubs: Firebase Auth and Firestore (in memory).

const {describe, test, before, after, beforeEach} = require("node:test");
const assert = require("node:assert/strict");
const {startApi} = require("../support/harness");

let api;
before(async () => {
  api = await startApi();
  await api.fakes.auth.addUser("token-ada", {uid: "ada", email: "ada@lmu.edu", name: "Ada"});
  await api.fakes.auth.addUser("token-bob", {uid: "bob", email: "bob@lmu.edu"});
});
after(() => api.close());
beforeEach(() => api.fakes.db.reset());

const asAda = (path, json) => api.request("POST", path, {token: "token-ada", json});
const asBob = (path, json) => api.request("POST", path, {token: "token-bob", json});

describe("authentication on every assignment route", () => {
  for (const path of ["/assignments/create", "/assignments/read", "/assignments/patch",
    "/assignments/delete", "/assignments/review", "/assignments/review/approve", "/assignments/review/reject"]) {
    test(`${path} needs a valid token`, async () => {
      assert.equal((await api.request("POST", path, {json: {}})).status, 401);
      assert.equal((await api.request("POST", path, {token: "forged", json: {}})).status, 401);
    });
  }
});

describe("create → read → patch → delete", () => {
  test("a manual assignment goes through its whole life cycle", async () => {
    const created = await asAda("/assignments/create", {
      title: "  Project proposal ", courseId: "CMSI-4071", dueAt: "2026-12-20T07:59:00.000Z", type: "project",
    });
    assert.equal(created.status, 201);
    const id = created.data.id;
    assert.equal(created.data.assignment.title, "Project proposal");

    let read = await asAda("/assignments/read", {});
    assert.equal(read.status, 200);
    assert.equal(read.data.assignments.length, 1);
    const [a] = read.data.assignments;
    assert.equal(a.id, id);
    assert.equal(a.dueAt, "2026-12-20T07:59:00.000Z");
    assert.equal(a.reviewStatus, "approved");
    assert.equal(a.type, "project");

    const patched = await asAda("/assignments/patch", {id, status: "completed", title: "Proposal v2"});
    assert.equal(patched.status, 200);
    read = await asAda("/assignments/read", {});
    assert.equal(read.data.assignments[0].status, "completed");
    assert.equal(read.data.assignments[0].title, "Proposal v2");

    assert.equal((await asAda("/assignments/delete", {id})).status, 200);
    read = await asAda("/assignments/read", {});
    assert.deepEqual(read.data.assignments, []);
  });

  test("delete also accepts the id in the query string", async () => {
    const {data} = await asAda("/assignments/create", {title: "Temp"});
    const res = await api.request("POST", `/assignments/delete?id=${data.id}`, {token: "token-ada"});
    assert.equal(res.status, 200);
    assert.deepEqual(await api.fakes.db.dump("users/ada/assignments/"), {});
  });
});

describe("validation and error codes", () => {
  test("create needs a non-empty string title (400)", async () => {
    for (const body of [{}, {title: ""}, {title: "   "}, {title: 42}]) {
      const res = await asAda("/assignments/create", body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(res.data.error, "Missing required field: title");
    }
  });

  test("patch and delete need an id (400)", async () => {
    assert.equal((await asAda("/assignments/patch", {status: "x"})).status, 400);
    assert.equal((await asAda("/assignments/delete", {})).status, 400);
  });

  test("patching an assignment that does not exist is 404, not an upsert", async () => {
    const res = await asAda("/assignments/patch", {id: "nope", title: "x"});
    assert.equal(res.status, 404);
    assert.deepEqual(res.data, {error: "Assignment not found"});
    assert.deepEqual(await api.fakes.db.dump("users/ada/"), {});
  });

  test("malformed JSON is rejected before reaching a handler", async () => {
    const res = await api.request("POST", "/assignments/create",
        {token: "token-ada", body: "{bad json", type: "application/json"});
    assert.equal(res.status, 400);
    assert.deepEqual(await api.fakes.db.dump(), {});
  });
});

describe("review-managed fields cannot be set by the client", () => {
  test("create ignores reviewStatus and similar fields", async () => {
    const {data} = await asAda("/assignments/create", {
      title: "Sneaky", reviewStatus: "rejected", pendingChanges: {title: "x"}, brightspace: {orgUnitId: 1},
    });
    const stored = await api.fakes.db.get(`users/ada/assignments/${data.id}`);
    assert.equal(stored.reviewStatus, "approved");
    assert.equal(stored.pendingChanges, undefined);
    assert.equal(stored.brightspace, undefined);
  });

  test("patch ignores id, userId and review fields", async () => {
    const {data} = await asAda("/assignments/create", {title: "Mine"});
    await asAda("/assignments/patch", {id: data.id, userId: "bob", reviewStatus: "pending_review", status: "done"});
    const stored = await api.fakes.db.get(`users/ada/assignments/${data.id}`);
    assert.equal(stored.userId, "ada");
    assert.equal(stored.reviewStatus, "approved");
    assert.equal(stored.status, "done");
  });
});

describe("users only see their own data", () => {
  test("another user's assignment is invisible and cannot be changed", async () => {
    const {data} = await asAda("/assignments/create", {title: "Ada's"});
    assert.deepEqual((await asBob("/assignments/read", {})).data.assignments, []);

    // Bob's patch targets users/bob/assignments/{id}, which does not exist.
    assert.equal((await asBob("/assignments/patch", {id: data.id, title: "Hacked"})).status, 404);
    await asBob("/assignments/delete", {id: data.id});
    const stored = await api.fakes.db.get(`users/ada/assignments/${data.id}`);
    assert.equal(stored.title, "Ada's");
  });
});

describe("read filters unreviewed imports", () => {
  test("pending and rejected imports are hidden unless includeUnreviewed is true", async () => {
    const {db} = api.fakes;
    await db.seed("users/ada/assignments/m1", {title: "Manual", reviewStatus: "approved", dueAt: null});
    await db.seed("users/ada/assignments/p1", {title: "New import", reviewStatus: "pending_review", reviewReason: "new"});
    await db.seed("users/ada/assignments/c1", {title: "Changed", reviewStatus: "pending_review", reviewReason: "changed"});
    await db.seed("users/ada/assignments/r1", {title: "Rejected", reviewStatus: "rejected"});

    const visible = (await asAda("/assignments/read", {})).data.assignments.map((a) => a.id).sort();
    assert.deepEqual(visible, ["c1", "m1"]);
    const all = (await asAda("/assignments/read", {includeUnreviewed: true})).data.assignments;
    assert.equal(all.length, 4);
  });
});
