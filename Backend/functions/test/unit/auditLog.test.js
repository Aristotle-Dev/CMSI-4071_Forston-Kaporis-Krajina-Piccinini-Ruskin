// Unit tests: src/helpers/auditLog.js (AuditLogger).
// Stubs: in-memory Firestore, global fetch.

const {describe, test, beforeEach, afterEach} = require("node:test");
const assert = require("node:assert/strict");
const {install} = require("../support/fakeFirestore");
const {stubFetch, jsonResponse} = require("../support/harness");

const {db} = install();
const {
  auditContextMiddleware,
  currentContext,
  logApiAccess,
  logBrightspaceEvent,
  brightspaceFetch,
  counterKey,
} = require("../../src/helpers/auditLog");

const logs = () => Object.values(db.dump("auditLogs/"));
const usage = () => Object.values(db.dump("brightspaceUsage/"))[0];

let fetchStub;
beforeEach(() => db.reset());
afterEach(() => fetchStub?.restore());

test("counterKey turns endpoints into stable Firestore map keys", () => {
  const cases = [
    ["/d2l/api/le/1.100/12345/calendar/events/myEvents/", "le_:ver_:id_calendar_events_myEvents"],
    ["/d2l/api/lp/1.64/enrollments/myenrollments/", "lp_:ver_enrollments_myenrollments"],
    ["/core/connect/token", "core_connect_token"],
    ["list_courses", "list_courses"],
    ["connect_completed:success", "connect_completed:success"],
    ["/", "root"],
    ["", "root"],
  ];
  for (const [input, expected] of cases) assert.equal(counterKey(input), expected, input);
  assert.equal(counterKey("x".repeat(500)).length, 120);
});

describe("writers", () => {
  test("logApiAccess writes a record and increments daily counters", async () => {
    await logApiAccess({uid: "u1", endpoint: "/d2l/api/lp/1.64/x/", method: "get", statusCode: 200, latencyMs: 12, action: "list_courses"});
    await logApiAccess({uid: "u1", endpoint: "/d2l/api/lp/1.64/x/", method: "GET", statusCode: 500, latencyMs: 8, error: "boom"});
    const records = logs();
    assert.equal(records.length, 2);
    assert.equal(records[0].kind, "api_call");
    assert.equal(records[0].method, "GET");
    assert.equal(records[1].error, "boom");
    const day = usage();
    assert.equal(day.date, new Date().toISOString().slice(0, 10));
    assert.equal(day.totalCalls, 2);
    assert.equal(day.errorCalls, 1);
    assert.equal(day.totalLatencyMs, 20);
    assert.deepEqual(day.byStatus, {200: 1, 500: 1});
    assert.deepEqual(day.byAction, {list_courses: 1});
  });

  test("logBrightspaceEvent counts events by action and outcome", async () => {
    await logBrightspaceEvent({uid: "u1", action: "connect_started"});
    await logBrightspaceEvent({uid: "u1", action: "connect_started", outcome: "failure", details: {why: "x"}});
    await logBrightspaceEvent({action: "connect_started"});
    assert.deepEqual(usage().events, {"connect_started:success": 2, "connect_started:failure": 1});
    assert.equal(logs()[2].uid, "unknown");
  });

  test("a failed audit write never throws (it falls back to the console)", async () => {
    db.failWritesTo = (p) => p.startsWith("auditLogs/");
    await logBrightspaceEvent({uid: "u1", action: "connect_started"});
    assert.deepEqual(db.dump(), {});
  });

  test("the request context supplies requestId, trigger and uid", async () => {
    const req = {method: "POST", baseUrl: "/brightspace", path: "/sync", user: {uid: "ctx-user"}};
    const headers = {};
    const res = {setHeader: (k, v) => (headers[k] = v)};
    await new Promise((resolve) => auditContextMiddleware(req, res, async () => {
      const ctx = currentContext();
      assert.equal(ctx.trigger, "POST /brightspace/sync");
      assert.equal(ctx.uid, "ctx-user");
      assert.equal(ctx.requestId, headers["X-Request-Id"]);
      await logBrightspaceEvent({action: "sync_completed"});
      resolve();
    }));
    assert.equal(logs()[0].uid, "ctx-user");
    assert.equal(logs()[0].trigger, "POST /brightspace/sync");
    assert.deepEqual(currentContext(), {requestId: null, trigger: null, uid: null});
  });
});

describe("brightspaceFetch", () => {
  test("logs the call and returns a response whose body is still readable", async () => {
    fetchStub = stubFetch([["https://bs.test/", () => jsonResponse({error: "nope"}, 403)]]);
    const res = await brightspaceFetch("https://bs.test/d2l/api/lp/1.64/x", {}, {uid: "u1", action: "a"});
    assert.equal(res.status, 403);
    assert.deepEqual(await res.json(), {error: "nope"});
    const [record] = logs();
    assert.equal(record.statusCode, 403);
    assert.equal(record.endpoint, "/d2l/api/lp/1.64/x");
    assert.match(record.error, /nope/);
  });

  test("network errors are logged with a null status and rethrown", async () => {
    fetchStub = stubFetch([["https://bs.test/", () => {
      throw new TypeError("fetch failed");
    }]]);
    await assert.rejects(() => brightspaceFetch("https://bs.test/x", {method: "POST"}, {uid: "u1"}), /fetch failed/);
    const [record] = logs();
    assert.equal(record.statusCode, null);
    assert.equal(record.method, "POST");
    assert.deepEqual(usage().byStatus, {network_error: 1});
  });
});
