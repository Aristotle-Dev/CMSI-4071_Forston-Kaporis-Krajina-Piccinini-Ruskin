/**
 * Website import pipeline:
 *
 *   URL ──fetchWebsite/extractHtml──▶ structured page
 *       ──toPageText──────────────▶ plain text
 *       ──callGemini──────────────▶ JSON suggestions
 *       ──parseLlmResponse────────▶ validated items
 *       ──saveImportedAssignments─▶ users/{uid}/assignments (pending_review)
 *
 * Nothing becomes final here. Items go into the same review queue as
 * Brightspace imports; the user approves (keeps) or rejects each one with
 * POST /assignments/review/approve|reject.
 *
 * Document IDs are stable (web_{hash of URL + title}), so importing the
 * same page again updates its items instead of duplicating them, a changed
 * due date on an approved item comes back as a "changed" review, and a
 * rejected item stays rejected.
 */

const crypto = require("crypto");
const {db, FieldValue} = require("../config.js");
const {extractWebsite} = require("../ingestion/webExtraction");
const {toPageText} = require("../ingestion/pageText");
const {
  LlmError,
  DEFAULT_MODEL,
  buildUserPrompt,
  callGemini,
  parseLlmResponse,
  todayIn,
} = require("../ingestion/llmExtraction");
const {saveImportedAssignments, getPendingReview} = require("./assignmentReview");

// Per-user cap so one account can't use up the shared free LLM quota.
const DAILY_IMPORT_LIMIT = 25;

/**
 * Error whose message is safe to show to the user.
 */
class WebsiteImportError extends Error {
  constructor(message, status) {
    super(message);
    this.name = "WebsiteImportError";
    this.status = status;
  }
}

/**
 * Counts one import against the user's daily limit (UTC day).
 *
 * @param {string} uid
 * @throws {WebsiteImportError} 429 when the limit is reached.
 */
async function reserveDailyImport(uid) {
  const ref = db.collection("users").doc(uid).collection("usage").doc("websiteImports");
  const day = new Date().toISOString().slice(0, 10);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const count = snap.exists && snap.data().day === day ? snap.data().count : 0;
    if (count >= DAILY_IMPORT_LIMIT) {
      throw new WebsiteImportError(
          `You've reached today's limit of ${DAILY_IMPORT_LIMIT} website imports. Try again tomorrow.`, 429);
    }
    tx.set(ref, {day, count: count + 1, updatedAt: FieldValue.serverTimestamp()});
  });
}

function hashId(...parts) {
  return crypto.createHash("sha256").update(parts.join("\n")).digest("hex").slice(0, 32);
}

/**
 * Turns validated LLM items into the shape saveImportedAssignments expects.
 * Titles that repeat on the page (e.g. weekly "Reading response") get the
 * due date added to their ID so each one is kept.
 *
 * @param {Array<Object>} assignments From parseLlmResponse().
 * @param {{sourceUrl: string, pageTitle: string, courseName: string|null}} source
 * @return {Array<Object>}
 */
function toImportItems(assignments, {sourceUrl, pageTitle, courseName}) {
  const titleCounts = new Map();
  for (const a of assignments) {
    const key = a.title.toLowerCase();
    titleCounts.set(key, (titleCounts.get(key) || 0) + 1);
  }
  return assignments.map((a) => {
    const titleKey = a.title.toLowerCase();
    const idKey = titleCounts.get(titleKey) > 1 ?
      `${titleKey}|${a.dueAt ? a.dueAt.toISOString() : ""}` :
      titleKey;
    return {
      id: `web_${hashId(sourceUrl, idKey)}`,
      title: a.title,
      dueAt: a.dueAt,
      type: a.type,
      source: "website",
      sourceUrl,
      courseId: null,
      courseName,
      confidence: a.confidence,
      extraction: {
        pageTitle: pageTitle || null,
        evidence: a.evidence,
        description: a.description,
        dueTimeStated: a.dueTimeStated,
      },
    };
  });
}

/**
 * Runs the full pipeline for one URL.
 *
 * @param {string} uid Firebase user ID.
 * @param {Object} args
 * @param {string} args.url Page to import.
 * @param {string|null} args.courseName Optional; overrides the page's.
 * @param {string} args.timeZone IANA zone for dates on the page.
 * @param {string} args.apiKey Gemini API key.
 * @return {Promise<Object>} Summary plus the items now awaiting review.
 */
async function importAssignmentsFromWebsite(uid, {url, courseName, timeZone, apiKey}) {
  await reserveDailyImport(uid);

  let page;
  try {
    page = await extractWebsite(url);
  } catch (error) {
    // webFetch/webExtraction errors are written for users (bad URL, HTTP
    // status, not HTML, too large, timeout, private address, ...).
    throw new WebsiteImportError(`Couldn't read that page: ${error.message}`, 422);
  }
  if (!page.hasText) {
    throw new WebsiteImportError(
        "No readable text was found on that page. It may need a sign-in or JavaScript to load.", 422);
  }

  const {text, truncated} = toPageText(page);
  const raw = await callGemini({
    apiKey,
    model: process.env.GEMINI_MODEL || DEFAULT_MODEL,
    userPrompt: buildUserPrompt({
      pageText: text, url: page.sourceUrl, title: page.title, today: todayIn(timeZone),
    }),
  });
  const parsed = parseLlmResponse(raw, {timeZone});

  const sourceUrl = page.requestedUrl;
  const items = toImportItems(parsed.assignments, {
    sourceUrl,
    pageTitle: page.title,
    courseName: courseName || parsed.courseName,
  });
  const counts = await saveImportedAssignments(uid, items);

  const warnings = [];
  if (truncated) warnings.push("The page was very long, so only the first part was read.");
  if (items.some((i) => !i.dueAt)) warnings.push("Some items have no due date on the page.");

  const pending = (await getPendingReview(uid)).filter((a) => a.sourceUrl === sourceUrl);
  console.info("Website import", {uid, host: new URL(sourceUrl).host, found: items.length,
    dropped: parsed.dropped, ...counts});

  return {
    source: {url: sourceUrl, title: page.title || null, courseName: courseName || parsed.courseName},
    found: items.length,
    counts,
    warnings,
    assignments: pending,
  };
}

module.exports = {
  importAssignmentsFromWebsite,
  WebsiteImportError,
  LlmError,
  DAILY_IMPORT_LIMIT,
  // exported for tests
  toImportItems,
};
