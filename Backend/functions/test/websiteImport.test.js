const {test} = require("node:test");
const assert = require("node:assert/strict");
const {extractHtml} = require("../src/ingestion/webExtraction");
const {toPageText} = require("../src/ingestion/pageText");
const {
  LlmError,
  buildUserPrompt,
  callGemini,
  parseLlmResponse,
  isValidTimeZone,
  todayIn,
  zonedTimeToUtc,
} = require("../src/ingestion/llmExtraction");
const {toImportItems} = require("../src/helpers/websiteImport");

const url = "https://course.example/syllabus";
const tz = "America/Los_Angeles";
const now = new Date("2026-12-01T12:00:00Z");

const geminiReply = (text, extra = {}) => async () => ({
  ok: true, status: 200,
  json: async () => ({candidates: [{content: {parts: [{text}]}, finishReason: "STOP"}], ...extra}),
});

// ---------------------------------------------------------------------------
// Page text
// ---------------------------------------------------------------------------

test("page text keeps headings, lists, and expands rowspan table cells", () => {
  const page = extractHtml(`<h1>CMSI 4071</h1><p>Intro</p><ul><li>Bring laptop</li></ul>
    <table><tr><th>Date</th><th>Work</th></tr>
    <tr><td rowspan="2">Dec 8</td><td>HW 1 due</td></tr>
    <tr><td>Quiz 1</td></tr></table>`, url);
  const {text, truncated} = toPageText(page);
  assert.equal(truncated, false);
  assert.match(text, /^# CMSI 4071/);
  assert.match(text, /- Bring laptop/);
  assert.match(text, /\| Dec 8 \| HW 1 due \|/);
  // The merged date cell is repeated on the second row.
  assert.match(text, /\| Dec 8 \| Quiz 1 \|/);
});

test("page text is truncated to the character limit", () => {
  const page = extractHtml(`<p>${"word ".repeat(1000)}</p>`, url);
  const result = toPageText(page, {maxChars: 100});
  assert.equal(result.truncated, true);
  assert.equal(result.text.length, 100);
});

// ---------------------------------------------------------------------------
// LLM call
// ---------------------------------------------------------------------------

test("callGemini sends JSON-schema request and returns the answer text", async () => {
  let sent;
  const fetchImpl = async (target, init) => {
    sent = {target, init, body: JSON.parse(init.body)};
    return geminiReply("{\"assignments\":[]}")();
  };
  const text = await callGemini({apiKey: "k", userPrompt: "hi", model: "m", fetchImpl});
  assert.equal(text, "{\"assignments\":[]}");
  assert.match(sent.target, /\/models\/m:generateContent$/);
  assert.equal(sent.init.headers["x-goog-api-key"], "k");
  assert.equal(sent.body.generationConfig.responseMimeType, "application/json");
  assert.ok(sent.body.generationConfig.responseSchema.properties.assignments);
  assert.match(sent.body.systemInstruction.parts[0].text, /untrusted/);
});

test("callGemini maps quota, HTTP and blocked responses to LlmError", async () => {
  const status = (code) => async () => ({ok: false, status: code, json: async () => ({error: {}})});
  await assert.rejects(callGemini({apiKey: "k", userPrompt: "x", fetchImpl: status(429)}),
      (e) => e instanceof LlmError && e.status === 429);
  await assert.rejects(callGemini({apiKey: "k", userPrompt: "x", fetchImpl: status(400)}),
      (e) => e instanceof LlmError && e.status === 502);
  await assert.rejects(callGemini({apiKey: "k", userPrompt: "x",
    fetchImpl: async () => ({ok: true, status: 200, json: async () => ({promptFeedback: {blockReason: "SAFETY"}})})}),
  (e) => e instanceof LlmError && e.status === 422);
  await assert.rejects(callGemini({apiKey: "k", userPrompt: "x",
    fetchImpl: async () => {
      throw new TypeError("network");
    }}), (e) => e instanceof LlmError);
  await assert.rejects(callGemini({apiKey: "", userPrompt: "x"}), /GEMINI_API_KEY/);
});

test("user prompt fences the page text and includes today's date", () => {
  const prompt = buildUserPrompt({pageText: "HW1 due Dec 8", url, title: "Syllabus", today: "2026-12-01"});
  assert.match(prompt, /Today's date: 2026-12-01/);
  assert.match(prompt, /<page_text>\nHW1 due Dec 8\n<\/page_text>/);
});

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

test("parses LLM JSON, converting local due times to UTC", () => {
  const raw = JSON.stringify({courseName: " CMSI 4071 ", assignments: [
    {title: "Homework 1", type: "assignment", dueDate: "2026-12-08", dueTime: "17:00",
      sourceText: "Dec 8 | HW 1 due 5pm", confidence: 0.9, description: "Recursion"},
    {title: "Final Exam", type: "exam", dueDate: "2026-12-15", dueTime: null,
      sourceText: "Final exam Dec 15", confidence: 1.4},
  ]});
  const {courseName, assignments, dropped} = parseLlmResponse(raw, {timeZone: tz, now});
  assert.equal(courseName, "CMSI 4071");
  assert.equal(dropped, 0);
  // 5 PM Pacific (PST, UTC-8) is 01:00 UTC the next day.
  assert.equal(assignments[0].dueAt.toISOString(), "2026-12-09T01:00:00.000Z");
  assert.equal(assignments[0].dueTimeStated, true);
  // No time → end of day, local.
  assert.equal(assignments[1].dueAt.toISOString(), "2026-12-16T07:59:00.000Z");
  assert.equal(assignments[1].dueTimeStated, false);
  assert.equal(assignments[1].confidence, 1);
});

test("rejects malformed answers and drops invalid items", () => {
  assert.throws(() => parseLlmResponse("not json", {timeZone: tz, now}), LlmError);
  assert.throws(() => parseLlmResponse("{\"items\":[]}", {timeZone: tz, now}), LlmError);

  const raw = "```json\n" + JSON.stringify({assignments: [
    {title: "", type: "quiz", dueDate: "2026-12-08"},
    null,
    {title: "Quiz 1", type: "pop-quiz", dueDate: "2026-02-31", dueTime: "25:00", confidence: "x"},
    {title: "quiz 1", type: "quiz", dueDate: "2026-02-31"},
    {title: "Ancient", type: "assignment", dueDate: "1999-01-01"},
  ]}) + "\n```";
  const {assignments, dropped} = parseLlmResponse(raw, {timeZone: tz, now});
  assert.equal(dropped, 3); // empty title, null, duplicate "quiz 1"
  assert.equal(assignments[0].type, "other");
  assert.equal(assignments[0].dueAt, null); // impossible date
  assert.equal(assignments[0].confidence, null);
  assert.equal(assignments[1].dueAt, null); // implausibly old
});

test("time zone helpers handle DST and validation", () => {
  assert.equal(zonedTimeToUtc(2026, 7, 1, 23, 59, tz).toISOString(), "2026-07-02T06:59:00.000Z");
  assert.equal(zonedTimeToUtc(2026, 3, 8, 12, 0, tz).toISOString(), "2026-03-08T19:00:00.000Z");
  assert.equal(isValidTimeZone(tz), true);
  assert.equal(isValidTimeZone("Not/AZone"), false);
  assert.equal(isValidTimeZone(42), false);
  assert.equal(todayIn("Asia/Tokyo", new Date("2026-12-01T20:00:00Z")), "2026-12-02");
});

// ---------------------------------------------------------------------------
// Import items
// ---------------------------------------------------------------------------

test("import items get stable IDs; repeated titles stay distinct", () => {
  const d1 = new Date("2026-12-08T08:00:00Z");
  const d2 = new Date("2026-12-15T08:00:00Z");
  const base = {type: "reading", description: null, evidence: "row", confidence: 0.8, dueTimeStated: false};
  const assignments = [
    {...base, title: "Reading response", dueAt: d1},
    {...base, title: "Reading Response", dueAt: d2},
    {...base, title: "Project", dueAt: d1},
  ];
  const source = {sourceUrl: url, pageTitle: "Syllabus", courseName: "CMSI 4071"};
  const items = toImportItems(assignments, source);
  assert.equal(new Set(items.map((i) => i.id)).size, 3);
  assert.ok(items.every((i) => /^web_[0-9a-f]{32}$/.test(i.id)));
  assert.equal(items[2].source, "website");
  assert.equal(items[2].extraction.pageTitle, "Syllabus");

  // Re-importing gives the same IDs; a unique title keeps its ID when its date changes.
  const again = toImportItems([...assignments.slice(0, 2), {...assignments[2], dueAt: d2}], source);
  assert.deepEqual(again.map((i) => i.id), items.map((i) => i.id));
  // A different page gives different IDs.
  const other = toImportItems(assignments, {...source, sourceUrl: "https://other.example/"});
  assert.notEqual(other[2].id, items[2].id);
});
