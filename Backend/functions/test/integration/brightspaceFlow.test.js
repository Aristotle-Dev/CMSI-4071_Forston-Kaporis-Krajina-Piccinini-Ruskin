// Integration: the whole Brightspace feature through index.js `api`:
// AuthGuard + Brightspace routes/handlers + OAuth client (PKCE) + TokenStore
// (encryption) + Brightspace API client + ReviewService + AuditLogger.
// Stubs: Firebase Auth and Firestore (in memory); D2L OAuth and the
// Brightspace REST API (scripted fetch, see `lms` below).
//
// The tests in "connect, sync, review, disconnect" run in order and share
// state, like one user's session.

const {describe, test, before, after} = require("node:test");
const assert = require("node:assert/strict");
const {startApi, stubFetch, jsonResponse} = require("../support/harness");
const {TEST_ENV} = require("../support/fakeFirestore");

const BASE = TEST_ENV.BRIGHTSPACE_BASE_URL;
const TOKEN_URL = "https://auth.brightspace.com/core/connect/token";

// A scripted Brightspace: courses, their due-date events, and failures.
const lms = {
  courses: [],
  events: {}, // orgUnitId -> [event]
  failCourse: {}, // orgUnitId -> HTTP status
  token: {status: 200, body: {access_token: "access-1", refresh_token: "refresh-1", expires_in: 3600}},
};

function dueEvent(org, id, title, due) {
  return {
    CalendarEventId: id * 10, OrgUnitId: org, OrgUnitName: `Course ${org}`, Title: title,
    EventType: 6, IsAssociatedWithEntity: true, EndDateTime: due,
    AssociatedEntity: {AssociatedEntityType: "D2L.LE.Dropbox.Dropbox", AssociatedEntityId: id},
  };
}

function lmsRoutes() {
  return [
    [TOKEN_URL, () => jsonResponse(lms.token.body, lms.token.status)],
    [`${BASE}/d2l/api/lp/`, () => ({
      Items: lms.courses.map((c) => ({OrgUnit: {Id: c.id, Name: c.name, Code: null}, Access: {IsActive: true, CanAccess: true}})),
      PagingInfo: {HasMoreItems: false},
    })],
    [new RegExp(`^${BASE}/d2l/api/le/[\\d.]+/(\\d+)/calendar/`), (url) => {
      const org = Number(url.match(/\/(\d+)\/calendar/)[1]);
      if (lms.failCourse[org]) return jsonResponse({}, lms.failCourse[org]);
      return {Objects: lms.events[org] || [], Next: null};
    }],
  ];
}

let api;
let fetchStub;
before(async () => {
  api = await startApi();
  await api.fakes.auth.addUser("token-ada", {uid: "ada"});
  fetchStub = stubFetch(lmsRoutes());
});
after(async () => {
  fetchStub.restore();
  await api.close();
});

const call = (method, path, json) => api.request(method, path, {token: "token-ada", json});
const auditActions = async () => Object.values(await api.fakes.db.dump("auditLogs/"))
    .filter((r) => r.kind === "event").map((r) => `${r.action}:${r.outcome}`);

describe("connect, sync, review, disconnect", () => {
  let state;

  test("connect returns a PKCE authorize URL and stores the verifier", async () => {
    const res = await call("POST", "/brightspace/connect", {});
    assert.equal(res.status, 200);
    assert.ok(res.headers.get("x-request-id"));
    const url = new URL(res.data.authorizeUrl);
    state = url.searchParams.get("state");
    const pending = await api.fakes.db.get("users/ada/brightspaceAuth/pending");
    assert.equal(pending.state, state);
    const {generateCodeChallenge} = require("../../src/helpers/crypto");
    assert.equal(url.searchParams.get("code_challenge"), generateCodeChallenge(pending.codeVerifier));
    assert.equal(res.data.testLoginUrl, null);
  });

  test("the callback exchanges the code and redirects to the app", async () => {
    const verifier = (await api.fakes.db.get("users/ada/brightspaceAuth/pending")).codeVerifier;
    const res = await api.request("GET", `/brightspace/callback?code=auth-code-1&state=${state}`);
    assert.equal(res.status, 302);
    assert.equal(res.headers.get("location"), `${TEST_ENV.APP_URL}/brightspace/success`);

    const exchange = new URLSearchParams(fetchStub.calls.at(-1).init.body);
    assert.equal(exchange.get("code"), "auth-code-1");
    assert.equal(exchange.get("code_verifier"), verifier);

    const stored = await api.fakes.db.get("users/ada/brightspaceAuth/tokens");
    assert.ok(stored.encryptedRefreshToken);
    assert.ok(!JSON.stringify(stored).includes("refresh-1"), "refresh token is encrypted at rest");
    assert.equal(await api.fakes.db.get("users/ada/brightspaceAuth/pending"), undefined, "state is single-use");
  });

  test("the same state cannot be used twice", async () => {
    const res = await api.request("GET", `/brightspace/callback?code=again&state=${state}`);
    assert.equal(res.status, 400);
  });

  test("status is connected; connecting again needs reconnect: true", async () => {
    assert.deepEqual((await call("GET", "/brightspace/status")).data, {connected: true});
    assert.equal((await call("POST", "/brightspace/connect", {})).status, 409);
    assert.equal((await call("POST", "/brightspace/connect", {reconnect: true})).status, 200);
  });

  test("sync imports due dates into the review queue and reports course errors", async () => {
    lms.courses = [{id: 101, name: "CMSI 4071"}, {id: 202, name: "Hidden"}];
    lms.events = {101: [
      dueEvent(101, 1, "Lab 1", "2026-12-05T07:59:00.000Z"),
      dueEvent(101, 2, "Lab 2", "2026-12-12T07:59:00.000Z"),
    ]};
    lms.failCourse = {202: 403};

    const res = await call("POST", "/brightspace/sync", {});
    assert.equal(res.status, 200);
    assert.equal(res.data.found, 2);
    assert.equal(res.data.created, 2);
    assert.equal(res.data.needsReview, 2);
    assert.deepEqual(res.data.errors.map((e) => [e.orgUnitId, e.status]), [[202, 403]]);

    const queue = (await call("POST", "/assignments/review", {})).data.assignments;
    assert.deepEqual(queue.map((a) => a.id), ["bs_101_assignment_1", "bs_101_assignment_2"]);
    assert.deepEqual((await call("POST", "/assignments/read", {})).data.assignments, [], "nothing on the dashboard yet");
  });

  test("the access token is cached: a second call does not refresh again", async () => {
    const before = fetchStub.calls.filter((c) => c.url === TOKEN_URL).length;
    const res = await call("GET", "/brightspace/courses");
    assert.equal(res.status, 200);
    assert.deepEqual(res.data.courses.map((c) => c.orgUnitId), [101, 202]);
    assert.equal(fetchStub.calls.filter((c) => c.url === TOKEN_URL).length, before);
    assert.equal(fetchStub.calls.at(-1).init.headers.Authorization, "Bearer access-1");
  });

  test("approved items reach the dashboard; a later date change waits for review", async () => {
    await call("POST", "/assignments/review/approve", {ids: ["bs_101_assignment_1", "bs_101_assignment_2"]});
    lms.events[101][0] = dueEvent(101, 1, "Lab 1", "2026-12-07T07:59:00.000Z");

    const res = await call("POST", "/brightspace/sync", {});
    assert.equal(res.data.changed, 1);
    assert.equal(res.data.unchanged, 1);
    const lab1 = (await call("POST", "/assignments/read", {})).data.assignments.find((a) => a.id === "bs_101_assignment_1");
    assert.equal(lab1.dueAt, "2026-12-05T07:59:00.000Z");
    assert.equal(lab1.pendingChanges.dueAt, "2026-12-07T07:59:00.000Z");
  });

  test("course sync returns that course's queue; no access is 403", async () => {
    const res = await call("POST", "/brightspace/courses/101/sync", {});
    assert.equal(res.status, 200);
    assert.deepEqual(res.data.assignments.map((a) => a.id), ["bs_101_assignment_1"]);
    const denied = await call("POST", "/brightspace/courses/202/sync", {});
    assert.equal(denied.status, 403);
    assert.equal(denied.data.error, "You don't have access to this course in Brightspace");
  });

  test("disconnect deletes tokens and Brightspace items, keeping manual ones", async () => {
    await call("POST", "/assignments/create", {title: "My own task"});
    const res = await call("POST", "/brightspace/disconnect", {});
    assert.equal(res.status, 200);
    assert.deepEqual(await api.fakes.db.dump("users/ada/brightspaceAuth/"), {});
    const left = (await call("POST", "/assignments/read", {includeUnreviewed: true})).data.assignments;
    assert.deepEqual(left.map((a) => a.title), ["My own task"]);
    assert.deepEqual((await call("GET", "/brightspace/status")).data, {connected: false});
  });

  test("each step was written to the audit log", async () => {
    const actions = await auditActions();
    for (const expected of ["connect_started:success", "connect_completed:success", "connect_failed:failure",
      "sync_completed:success", "course_sync_completed:success", "course_sync_completed:failure", "disconnected:success"]) {
      assert.ok(actions.includes(expected), `missing ${expected}`);
    }
    const apiCalls = Object.values(await api.fakes.db.dump("auditLogs/")).filter((r) => r.kind === "api_call");
    assert.ok(apiCalls.some((r) => r.action === "token_exchange" && r.statusCode === 200));
    assert.ok(apiCalls.some((r) => r.action === "list_calendar_events" && r.statusCode === 403));
    assert.ok(apiCalls.every((r) => r.uid === "ada" && r.requestId));
  });
});

describe("error handling", () => {
  test("callback: denied consent, missing code and unknown state", async () => {
    const denied = await api.request("GET", "/brightspace/callback?error=access_denied");
    assert.equal(denied.status, 302);
    assert.equal(denied.headers.get("location"), `${TEST_ENV.APP_URL}/brightspace/error?reason=access_denied`);
    assert.equal((await api.request("GET", "/brightspace/callback?state=x")).status, 400);
    assert.equal((await api.request("GET", "/brightspace/callback?code=x&state=unknown")).status, 400);
  });

  test("callback: a failed token exchange redirects to the error page", async () => {
    const {data} = await call("POST", "/brightspace/connect", {reconnect: true});
    const state = new URL(data.authorizeUrl).searchParams.get("state");
    lms.token = {status: 400, body: {error: "invalid_grant"}};
    const res = await api.request("GET", `/brightspace/callback?code=bad&state=${state}`);
    assert.equal(res.headers.get("location"), `${TEST_ENV.APP_URL}/brightspace/error?reason=token_exchange_failed`);
    assert.deepEqual((await call("GET", "/brightspace/status")).data, {connected: false});
  });

  test("not connected: data routes answer 401 with reconnect", async () => {
    for (const [method, path] of [["GET", "/brightspace/courses"], ["GET", "/brightspace/assignments"],
      ["POST", "/brightspace/sync"], ["GET", "/brightspace/courses/101/assignments"]]) {
      const res = await call(method, path);
      assert.equal(res.status, 401, path);
      assert.equal(res.data.reconnect, true);
    }
  });

  test("a revoked refresh token answers 401 with reconnect", async () => {
    const {saveTokens} = require("../../src/helpers/brightspaceTokens");
    await saveTokens("ada", "revoked-refresh");
    lms.token = {status: 400, body: {error: "invalid_grant"}};
    const res = await call("POST", "/brightspace/sync", {});
    assert.equal(res.status, 401);
    assert.equal(res.data.reconnect, true);
  });

  test("Brightspace outages map to 502, OAuth outages to 503", async () => {
    lms.token = {status: 500, body: {}};
    assert.equal((await call("GET", "/brightspace/courses")).status, 503);

    lms.token = {status: 200, body: {access_token: "access-2", expires_in: 3600}};
    lms.failCourse = {101: 500};
    const res = await call("GET", "/brightspace/courses/101/assignments");
    assert.equal(res.status, 502);
    assert.deepEqual(res.data, {error: "Failed to fetch Brightspace assignments"});
  });

  test("query validation: dates, order and numeric course ids (400)", async () => {
    assert.equal((await call("POST", "/brightspace/sync", {start: "not-a-date"})).status, 400);
    assert.equal((await call("POST", "/brightspace/sync", {start: "2026-12-10", end: "2026-12-01"})).status, 400);
    assert.equal((await call("GET", "/brightspace/courses/abc/assignments")).status, 400);
    assert.equal((await call("POST", "/brightspace/courses/abc/sync", {})).status, 400);
  });

  test("routes need a Firebase token, except the OAuth callback", async () => {
    for (const [method, path] of [["POST", "/brightspace/connect"], ["POST", "/brightspace/disconnect"],
      ["GET", "/brightspace/status"], ["POST", "/brightspace/sync"]]) {
      assert.equal((await api.request(method, path)).status, 401, path);
    }
  });
});
