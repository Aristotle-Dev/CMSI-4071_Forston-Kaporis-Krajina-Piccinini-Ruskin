// Unit tests: src/helpers/brightspaceApi.js (Brightspace API client).
// Stubs: global fetch (Brightspace + D2L OAuth), in-memory Firestore
// (token store and audit log).

const {describe, test, beforeEach, afterEach} = require("node:test");
const assert = require("node:assert/strict");
const {install} = require("../support/fakeFirestore");
const {stubFetch, jsonResponse} = require("../support/harness");

const {db} = install();
const bs = require("../../src/helpers/brightspaceApi");
const {saveTokens} = require("../../src/helpers/brightspaceTokens");
const {encrypt} = require("../../src/helpers/crypto");

const BASE = process.env.BRIGHTSPACE_BASE_URL;
const TOKENS = "users/u1/brightspaceAuth/tokens";

function event(id, {type = "D2L.LE.Dropbox.Dropbox", due = "2026-12-10T07:59:00.000Z", org = 101, ...extra} = {}) {
  return {
    CalendarEventId: 9000 + id, OrgUnitId: org, OrgUnitName: "CMSI 4071", Title: `Item ${id}`,
    EventType: 6, IsAssociatedWithEntity: true, EndDateTime: due,
    AssociatedEntity: {AssociatedEntityType: type, AssociatedEntityId: id, Link: `${BASE}/d2l/item/${id}`},
    ...extra,
  };
}

let fetchStub;
beforeEach(() => db.reset());
afterEach(() => fetchStub?.restore());

describe("normalizeEvent", () => {
  test("maps a due-date event to an assignment with a stable id", () => {
    assert.deepEqual(bs.normalizeEvent(event(5)), {
      id: "bs_101_assignment_5",
      title: "Item 5",
      courseId: "101",
      courseName: "CMSI 4071",
      dueAt: "2026-12-10T07:59:00.000Z",
      type: "assignment",
      source: "brightspace",
      sourceUrl: `${BASE}/d2l/item/5`,
      brightspace: {orgUnitId: 101, entityType: "D2L.LE.Dropbox.Dropbox", entityId: 5, calendarEventId: 9005},
    });
  });

  test("maps quizzes, discussions and surveys; all-day events use StartDay", () => {
    assert.equal(bs.normalizeEvent(event(1, {type: "D2L.LE.Quizzing.Quiz"})).type, "quiz");
    assert.equal(bs.normalizeEvent(event(2, {type: "D2L.LE.Discussions.DiscussionTopic"})).type, "discussion");
    assert.equal(bs.normalizeEvent(event(3, {type: "D2L.LE.Survey.Survey"})).type, "survey");
    const allDay = bs.normalizeEvent(event(4, {EndDateTime: null, StartDay: "2026-12-11"}));
    assert.equal(allDay.dueAt, "2026-12-11");
  });

  test("skips events that are not due dates of known entities", () => {
    assert.equal(bs.normalizeEvent(event(1, {IsAssociatedWithEntity: false})), null);
    assert.equal(bs.normalizeEvent(event(1, {AssociatedEntity: null})), null);
    assert.equal(bs.normalizeEvent(event(1, {EventType: 1})), null);
    assert.equal(bs.normalizeEvent(event(1, {type: "D2L.LE.Content.Topic"})), null);
    assert.equal(bs.normalizeEvent(event(1, {EndDateTime: null})), null);
  });
});

describe("brightspaceGet", () => {
  test("adds the bearer token and query, skipping null values", async () => {
    fetchStub = stubFetch([[BASE, () => ({ok: 1})]]);
    assert.deepEqual(await bs.brightspaceGet("u1", "tok", "/d2l/api/x/", {a: 1, b: null, c: undefined}), {ok: 1});
    const {url, init} = fetchStub.calls[0];
    assert.equal(url, `${BASE}/d2l/api/x/?a=1`);
    assert.equal(init.headers.Authorization, "Bearer tok");
  });

  test("refuses to send the token to another origin", async () => {
    fetchStub = stubFetch([]);
    await assert.rejects(() => bs.brightspaceGet("u1", "tok", "https://evil.test/steal"),
        (err) => err instanceof bs.BrightspaceApiError && err.status === 400);
    assert.equal(fetchStub.calls.length, 0);
  });

  test("retries once after 429, then reports a persistent 429", async () => {
    let n = 0;
    fetchStub = stubFetch([[BASE, () => (++n === 1 ?
      new Response("slow down", {status: 429, headers: {"Retry-After": "0.01"}}) : {ok: true})]]);
    assert.deepEqual(await bs.brightspaceGet("u1", "tok", "/x"), {ok: true});

    fetchStub.restore();
    fetchStub = stubFetch([[BASE, () => new Response("", {status: 429, headers: {"Retry-After": "0.01"}})]]);
    await assert.rejects(() => bs.brightspaceGet("u1", "tok", "/x"), (err) => err.status === 429);
    assert.equal(fetchStub.calls.length, 2);
  });

  test("a 401 discards the cached access token", async () => {
    await saveTokens("u1", "refresh");
    await db.doc(TOKENS).update({encryptedAccessToken: encrypt("tok"), accessTokenExpiresAt: Date.now() + 3600e3});
    fetchStub = stubFetch([[BASE, () => jsonResponse({}, 401)]]);
    await assert.rejects(() => bs.brightspaceGet("u1", "tok", "/x"), (err) => err.status === 401);
    assert.equal(db.get(TOKENS).encryptedAccessToken, null);
  });

  test("other errors carry status and endpoint", async () => {
    fetchStub = stubFetch([[BASE, () => jsonResponse({}, 403)]]);
    await assert.rejects(() => bs.brightspaceGet("u1", "tok", "/d2l/api/le/x"),
        (err) => err.status === 403 && err.endpoint === "/d2l/api/le/x" && /failed \(403\)/.test(err.message));
  });
});

describe("getAccessToken", () => {
  test("throws 401 when Brightspace is not connected", async () => {
    await assert.rejects(() => bs.getAccessToken("u1"), (err) => err.status === 401);
  });

  test("refreshes once, then uses the cached token", async () => {
    await saveTokens("u1", "refresh-1");
    fetchStub = stubFetch([["https://auth.brightspace.com/", () =>
      ({access_token: "access-1", refresh_token: "refresh-2", expires_in: 3600})]]);
    assert.equal(await bs.getAccessToken("u1"), "access-1");
    assert.equal(await bs.getAccessToken("u1"), "access-1");
    assert.equal(fetchStub.calls.length, 1);
  });

  test("a revoked refresh token becomes 401 (reconnect) and frees the lock", async () => {
    await saveTokens("u1", "refresh-1");
    fetchStub = stubFetch([["https://auth.brightspace.com/", () => jsonResponse({error: "invalid_grant"}, 400)]]);
    await assert.rejects(() => bs.getAccessToken("u1"), (err) => err.status === 401 && /reconnect/.test(err.message));
    assert.equal(db.get(TOKENS).refreshLock, null);
  });

  test("an OAuth outage becomes 503", async () => {
    await saveTokens("u1", "refresh-1");
    fetchStub = stubFetch([["https://auth.brightspace.com/", () => jsonResponse({}, 500)]]);
    await assert.rejects(() => bs.getAccessToken("u1"), (err) => err.status === 503);
  });
});

describe("courses and assignments", () => {
  const enrollment = (id, name) => ({OrgUnit: {Id: id, Name: name, Code: `C${id}`}, Access: {IsActive: true, CanAccess: true}});

  test("fetchMyCourses follows bookmarks across pages", async () => {
    fetchStub = stubFetch([[BASE, (url) => (new URL(url).searchParams.get("bookmark") ?
      {Items: [enrollment(2, "B")], PagingInfo: {HasMoreItems: false}} :
      {Items: [enrollment(1, "A")], PagingInfo: {HasMoreItems: true, Bookmark: "bm1"}})]]);
    const courses = await bs.fetchMyCourses("u1", "tok", {activeOnly: true});
    assert.deepEqual(courses.map((c) => [c.orgUnitId, c.name, c.isActive]), [[1, "A", true], [2, "B", true]]);
    assert.equal(new URL(fetchStub.calls[0].url).searchParams.get("isActive"), "true");
    assert.equal(new URL(fetchStub.calls[0].url).searchParams.get("orgUnitTypeId"), "3");
  });

  test("fetchCourseAssignments follows Next, de-duplicates and filters by type", async () => {
    fetchStub = stubFetch([[BASE, (url) => (url.includes("page=2") ?
      {Objects: [event(1), event(3, {type: "D2L.LE.Quizzing.Quiz"})], Next: null} :
      {Objects: [event(1), event(2)], Next: `${BASE}/d2l/api/le/1.100/101/calendar/events/myEvents/?page=2`})]]);
    const all = await bs.fetchCourseAssignments("u1", "tok", 101);
    assert.deepEqual(all.map((a) => a.id).sort(), ["bs_101_assignment_1", "bs_101_assignment_2", "bs_101_quiz_3"]);

    const quizzes = await bs.fetchCourseAssignments("u1", "tok", 101, {types: ["quiz"]});
    assert.deepEqual(quizzes.map((a) => a.type), ["quiz"]);
  });

  test("fetchAssignmentsForCourses reports per-course errors and sorts by due date", async () => {
    fetchStub = stubFetch([[BASE, (url) => {
      if (url.includes("/202/")) return jsonResponse({}, 403);
      const org = Number(url.match(/\/(\d+)\/calendar/)[1]);
      return {Objects: [event(org, {org, due: org === 101 ? "2026-12-20T00:00:00Z" : "2026-12-05T00:00:00Z"})]};
    }]]);
    const {assignments, errors} = await bs.fetchAssignmentsForCourses("u1", "tok",
        [{orgUnitId: 101}, {orgUnitId: 202}, {orgUnitId: 303}]);
    assert.deepEqual(assignments.map((a) => a.courseId), ["303", "101"]);
    assert.equal(errors.length, 1);
    assert.equal(errors[0].orgUnitId, 202);
    assert.equal(errors[0].status, 403);
    assert.equal(typeof errors[0].message, "string");
  });

  test("courseWindow spans a year either side of today", () => {
    const {startDateTime, endDateTime} = bs.courseWindow();
    const days = (Date.parse(endDateTime) - Date.parse(startDateTime)) / 86400e3;
    assert.equal(Math.round(days), 730);
  });
});
