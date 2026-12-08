/**
 * Website import pipeline:
 *
 *   URL ──fetchWebsite/extractHtml──▶ structured page
 *       ──toPageText──────────────▶ plain text
 *       ──callGemini──────────────▶ JSON suggestions
 *       ──parseLlmResponse────────▶ validated items
 *       ──saveImportedAssignments─▶ users/{uid}/assignments (pending_review)
 *
 * The first LLM call also sees a numbered list of same-site links
 * (candidateLinks). If it can't work out the due dates (e.g. the page says
 * "Week 05" but never gives the term's dates), it may ask for up to
 * MAX_EXTRA_PAGES of them by number; Gemini then gets one more call with
 * the main page plus those pages. Never more than two calls per import.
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
const {candidateLinks} = require("../ingestion/linkCandidates");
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
// Pages the LLM may ask to read after the main page, in one extra round.
const MAX_EXTRA_PAGES = 2;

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
 * One LLM call over `pages` (main page first).
 *
 * @return {Promise<{parsed: Object, truncated: boolean}>}
 */
async function askLlm({pages, links, timeZone, apiKey, model, llm}) {
  let truncated = false;
  const promptPages = pages.map((page) => {
    const result = toPageText(page);
    truncated = truncated || result.truncated;
    return {url: page.sourceUrl, title: page.title, text: result.text};
  });
  const raw = await llm({
    apiKey,
    model,
    userPrompt: buildUserPrompt({pages: promptPages, links, today: todayIn(timeZone)}),
  });
  return {parsed: parseLlmResponse(raw, {timeZone}), truncated};
}

/**
 * Fetches the links the LLM asked for. Numbers not on the list, pages that
 * fail, redirect off the site, or have no text are skipped.
 *
 * @return {Promise<Array<Object>>} Extracted pages.
 */
async function readRequestedPages(page, links, numbers, fetchPage) {
  const byNumber = new Map(links.map((link) => [link.n, link]));
  const picked = numbers.map((n) => byNumber.get(n)).filter(Boolean).slice(0, MAX_EXTRA_PAGES);
  const host = new URL(page.sourceUrl).host;
  const results = await Promise.allSettled(picked.map((link) => fetchPage(link.url)));
  const pages = [];
  results.forEach((result, i) => {
    if (result.status === "rejected") {
      console.warn("Linked page unreadable", {url: picked[i].url, error: result.reason?.message});
      return;
    }
    const extra = result.value;
    if (new URL(extra.sourceUrl).host !== host || extra.sourceUrl === page.sourceUrl || !extra.hasText) return;
    if (pages.some((p) => p.sourceUrl === extra.sourceUrl)) return;
    pages.push(extra);
  });
  return pages;
}

/**
 * Asks the LLM for the assignments on `page`, reading up to
 * MAX_EXTRA_PAGES linked pages if it says it needs them.
 *
 * @param {Object} page From extractWebsite().
 * @param {Object} args
 * @param {string} args.timeZone
 * @param {string} args.apiKey
 * @param {string} [args.model]
 * @param {Function} [args.fetchPage] Injectable for offline tests only.
 * @param {Function} [args.llm] Injectable for offline tests only.
 * @return {Promise<{parsed: Object, extraPages: Array<Object>,
 *   warnings: string[]}>}
 */
async function findAssignments(page, {
  timeZone, apiKey, model = DEFAULT_MODEL, fetchPage = extractWebsite, llm = callGemini,
}) {
  const links = candidateLinks(page);
  const first = await askLlm({pages: [page], links, timeZone, apiKey, model, llm});
  let {parsed, truncated} = first;
  let extraPages = [];
  const warnings = [];

  if (parsed.followLinks.length) {
    const pages = await readRequestedPages(page, links, parsed.followLinks, fetchPage);
    if (!pages.length) {
      warnings.push("Gather couldn't open the linked pages it needed, so some dates may be missing.");
    } else {
      try {
        const second = await askLlm({pages: [page, ...pages], links: [], timeZone, apiKey, model, llm});
        ({parsed} = second);
        truncated = truncated || second.truncated;
        extraPages = pages;
      } catch (error) {
        if (!(error instanceof LlmError)) throw error;
        // Keep the first answer rather than failing the whole import.
        warnings.push("Gather couldn't read the linked pages, so some dates may be missing.");
      }
    }
  }
  if (parsed.missingInfo) console.info("Website import missing info", {missingInfo: parsed.missingInfo});
  if (truncated) warnings.unshift("The page was very long, so only the first part was read.");
  return {parsed, extraPages, warnings};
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

  const {parsed, extraPages, warnings} = await findAssignments(page, {
    timeZone, apiKey, model: process.env.GEMINI_MODEL || DEFAULT_MODEL,
  });

  const sourceUrl = page.requestedUrl;
  const items = toImportItems(parsed.assignments, {
    sourceUrl,
    pageTitle: page.title,
    courseName: courseName || parsed.courseName,
  });
  const counts = await saveImportedAssignments(uid, items);

  if (items.some((i) => !i.dueAt)) warnings.push("Some items have no due date on the page.");

  const pending = (await getPendingReview(uid)).filter((a) => a.sourceUrl === sourceUrl);
  console.info("Website import", {uid, host: new URL(sourceUrl).host, found: items.length,
    dropped: parsed.dropped, extraPages: extraPages.length, ...counts});

  return {
    source: {
      url: sourceUrl,
      title: page.title || null,
      courseName: courseName || parsed.courseName,
      // Linked pages that were also read to fill in dates.
      pagesRead: extraPages.map((p) => ({url: p.sourceUrl, title: p.title || null})),
    },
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
  MAX_EXTRA_PAGES,
  // exported for tests
  toImportItems,
  findAssignments,
};
