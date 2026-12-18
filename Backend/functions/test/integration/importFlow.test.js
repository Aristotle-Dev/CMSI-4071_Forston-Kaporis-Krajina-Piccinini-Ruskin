// Integration: website/PDF import through index.js `api`:
// AuthGuard + website routes/handlers + PDF extraction (real pdf-parse) +
// LLM extraction (prompt, response validation) + ImportService (daily
// limit, drafts) + ReviewService + Firestore.
// Stubs: Firebase Auth and Firestore (in memory); the Gemini API
// (scripted fetch).

const {describe, test, before, after, beforeEach} = require("node:test");
const assert = require("node:assert/strict");
const {startApi, stubFetch, jsonResponse, geminiReply} = require("../support/harness");
const {makePdf} = require("../support/makePdf");
const {TEST_ENV} = require("../support/fakeFirestore");

const GEMINI = "https://generativelanguage.googleapis.com/";
const dayFromNow = (days) => new Date(Date.now() + days * 86400e3).toISOString().slice(0, 10);
const D1 = dayFromNow(20);
const D2 = dayFromNow(40);

const llmItem = (title, extra = {}) => ({
  title, type: "assignment", dueDate: null, dueTime: null, dueWeek: null, dueWeekday: null,
  description: null, sourceText: `${title} ...`, confidence: 0.9, ...extra,
});

let gemini; // what the stubbed Gemini answers with next
let api;
let fetchStub;
before(async () => {
  api = await startApi();
  await api.fakes.auth.addUser("token-ada", {uid: "ada"});
  fetchStub = stubFetch([[GEMINI, () => gemini()]]);
});
after(async () => {
  fetchStub.restore();
  await api.close();
});
beforeEach(async () => {
  await api.fakes.db.reset();
  fetchStub.calls.length = 0;
  gemini = () => geminiReply({
    courseName: "Data Structures",
    assignments: [
      llmItem("Homework 1", {dueDate: D1, dueTime: "17:00"}),
      llmItem("Midterm", {type: "exam", dueDate: D2}),
    ],
    missingInfo: null,
    followLinks: [],
  });
});

const syllabus = makePdf([["CMSI 2120 Data Structures", `Homework 1 due ${D1} at 5pm`, `Midterm on ${D2}`]]);
const uploadPdf = (query = "", pdf = syllabus) => api.request("POST", `/websites/import-pdf?timeZone=UTC${query}`,
    {token: "token-ada", body: pdf, type: "application/pdf"});
const post = (path, json) => api.request("POST", path, {token: "token-ada", json});

describe("PDF import", () => {
  test("found items land in the review queue, tagged with the file", async () => {
    const res = await uploadPdf("&fileName=syllabus.pdf");
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.equal(res.data.found, 2);
    assert.equal(res.data.counts.created, 2);
    assert.equal(res.data.source.courseName, "Data Structures");
    assert.equal(res.data.source.file.name, "syllabus.pdf");

    const [hw, midterm] = res.data.assignments;
    assert.equal(hw.title, "Homework 1");
    assert.equal(hw.dueAt, `${D1}T17:00:00.000Z`);
    assert.equal(hw.source, "pdf");
    assert.equal(hw.reviewStatus, "pending_review");
    assert.equal(hw.extraction.fileName, "syllabus.pdf");
    assert.equal(midterm.type, "exam");
    assert.equal(midterm.dueAt, `${D2}T23:59:00.000Z`, "a date with no time is due at 23:59");

    // The dashboard is unchanged until the user approves.
    assert.deepEqual((await post("/assignments/read", {})).data.assignments, []);
  });

  test("Gemini receives the PDF's text with the configured model and key", async () => {
    await uploadPdf();
    const [call] = fetchStub.calls;
    assert.ok(call.url.includes(`/${TEST_ENV.GEMINI_MODEL}:generateContent`));
    assert.equal(call.init.headers["x-goog-api-key"], TEST_ENV.GEMINI_API_KEY);
    const prompt = JSON.parse(call.init.body).contents[0].parts[0].text;
    assert.match(prompt, /Homework 1 due/);
  });

  test("importing the same file again does not duplicate items", async () => {
    await uploadPdf();
    const again = await uploadPdf();
    assert.deepEqual(again.data.counts, {created: 0, changed: 0, refreshed: 0, unchanged: 2, skippedRejected: 0});
    assert.equal(Object.keys(await api.fakes.db.dump("users/ada/assignments/")).length, 2);
  });

  test("approve one item, reject the other", async () => {
    const {data} = await uploadPdf();
    const [hw, midterm] = data.assignments;
    await post("/assignments/review/approve", {id: hw.id});
    await post("/assignments/review/reject", {id: midterm.id});
    const dashboard = (await post("/assignments/read", {})).data.assignments;
    assert.deepEqual(dashboard.map((a) => a.title), ["Homework 1"]);
  });
});

describe("asking the user for missing details", () => {
  beforeEach(() => {
    gemini = () => geminiReply({
      courseName: null,
      assignments: [llmItem("Essay 1", {dueWeek: 3, dueWeekday: "Fri"})],
      missingInfo: "No dates, only week numbers.",
      followLinks: [],
    });
  });

  test("a draft is kept until course name and term start are given", async () => {
    const first = await uploadPdf();
    assert.equal(first.status, 200);
    assert.deepEqual(first.data.needsDetails, {courseName: true, termStart: true});
    assert.match(first.data.draftId, /^[0-9a-f]{32}$/);
    assert.deepEqual(await api.fakes.db.dump("users/ada/assignments/"), {}, "nothing saved yet");

    const finish = await post("/websites/import/finish",
        {draftId: first.data.draftId, courseName: "Writing 101", termStart: dayFromNow(0)});
    assert.equal(finish.status, 200);
    const [essay] = finish.data.assignments;
    assert.equal(essay.courseName, "Writing 101");
    assert.equal(essay.extraction.dueFromWeek, 3);
    assert.ok(essay.dueAt, "week 3 became a date");
    assert.equal(fetchStub.calls.length, 1, "finishing does not call the LLM again");

    const again = await post("/websites/import/finish", {draftId: first.data.draftId, courseName: "x"});
    assert.equal(again.status, 410, "a draft is single-use");
  });

  test("a draft older than an hour has expired (410)", async () => {
    const {data} = await uploadPdf();
    await api.fakes.db.doc(`users/ada/websiteImportDrafts/${data.draftId}`)
        .update({createdAtMs: Date.now() - 61 * 60 * 1000});
    const res = await post("/websites/import/finish", {draftId: data.draftId, courseName: "x"});
    assert.equal(res.status, 410);
    assert.match(res.data.error, /expired/);
  });

  test("finish validates its input (400)", async () => {
    assert.equal((await post("/websites/import/finish", {})).status, 400);
    assert.equal((await post("/websites/import/finish", {draftId: "../x"})).status, 400);
    assert.equal((await post("/websites/import/finish",
        {draftId: "a".repeat(32), termStart: "2026-02-30"})).status, 400);
  });
});

describe("limits and failures", () => {
  test("the 26th import of the day is refused (429) before any LLM call", async () => {
    const day = new Date().toISOString().slice(0, 10);
    await api.fakes.db.seed("users/ada/usage/websiteImports", {day, count: 24});
    assert.equal((await uploadPdf()).status, 200);
    assert.equal((await api.fakes.db.get("users/ada/usage/websiteImports")).count, 25);
    const res = await uploadPdf();
    assert.equal(res.status, 429);
    assert.match(res.data.error, /limit of 25/);
    assert.equal(fetchStub.calls.length, 1);
  });

  test("yesterday's count does not carry over", async () => {
    await api.fakes.db.seed("users/ada/usage/websiteImports", {day: "2000-01-01", count: 25});
    assert.equal((await uploadPdf()).status, 200);
    assert.equal((await api.fakes.db.get("users/ada/usage/websiteImports")).count, 1);
  });

  test("Gemini quota, refusal and bad answers map to 429 / 422 / 502", async () => {
    gemini = () => jsonResponse({error: {status: "RESOURCE_EXHAUSTED"}}, 429);
    assert.equal((await uploadPdf()).status, 429);
    gemini = () => jsonResponse({promptFeedback: {blockReason: "SAFETY"}});
    assert.equal((await uploadPdf()).status, 422);
    gemini = () => jsonResponse({candidates: [{content: {parts: [{text: "not json"}]}}]});
    assert.equal((await uploadPdf()).status, 502);
    gemini = () => jsonResponse({}, 500);
    assert.equal((await uploadPdf()).status, 502);
    assert.deepEqual(await api.fakes.db.dump("users/ada/assignments/"), {});
  });

  test("unreadable and text-less PDFs are 422", async () => {
    const bad = await uploadPdf("", Buffer.from("%PDF-1.4 this is not really a pdf"));
    assert.equal(bad.status, 422);
    assert.match(bad.data.error, /Couldn't read that PDF/);
    const blank = await uploadPdf("", makePdf([[]]));
    assert.equal(blank.status, 422);
    assert.match(blank.data.error, /No readable text/);
    assert.equal(fetchStub.calls.length, 0);
  });

  test("request checks: auth 401, content type 415, details 400", async () => {
    assert.equal((await api.request("POST", "/websites/import-pdf", {body: syllabus, type: "application/pdf"})).status, 401);
    assert.equal((await post("/websites/import-pdf", {pdf: "x"})).status, 415);
    assert.equal((await uploadPdf("&termStart=yesterday")).status, 400);
    assert.equal((await uploadPdf(`&courseName=${"x".repeat(121)}`)).status, 400);
  });
});

describe("website import", () => {
  test("a URL is required (400)", async () => {
    assert.equal((await post("/websites/import", {})).status, 400);
    assert.equal((await post("/websites/import", {url: "   "})).status, 400);
    assert.equal((await post("/websites/import", {url: `https://x.test/${"a".repeat(2050)}`})).status, 400);
  });

  test("private and local addresses are refused without being fetched (422)", async () => {
    for (const url of ["http://127.0.0.1/", "http://localhost:8080/admin", "http://169.254.169.254/latest/meta-data/",
      "file:///etc/passwd"]) {
      const res = await post("/websites/import", {url});
      assert.equal(res.status, 422, url);
      assert.match(res.data.error, /Couldn't read that page/);
    }
    assert.equal(fetchStub.calls.length, 0);
  });
});
