/**
 * Website import pipeline:
 *
 *   URL ──fetchWebsite/extractHtml──▶ structured page
 *       (a URL that serves a PDF, or an uploaded PDF, goes through
 *       extractPdf instead, which gives the same structure)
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
 * If the pages don't say which course they are for, or date items only by
 * week number without the term's dates, the import stops before saving:
 * the LLM's answer is kept as a draft (users/{uid}/websiteImportDrafts)
 * and the user is asked for just what is missing. finishWebsiteImport()
 * then re-reads that answer with their details and saves the items; it
 * makes no LLM call and doesn't count against the daily limit.
 *
 * Nothing becomes final here. Items go into the same review queue as
 * Brightspace imports; the user approves (keeps) or rejects each one with
 * POST /assignments/review/approve|reject.
 *
 * Document IDs are stable (web_{hash of URL + title}), so importing the
 * same page again updates its items instead of duplicating them, a changed
 * due date on an approved item comes back as a "changed" review, and a
 * rejected item stays rejected. Uploaded PDFs have no URL: their IDs are
 * pdf_{hash of file contents + title}, so the same file uploaded again
 * updates its items; an edited file is a new source. Uploads can't follow
 * links (there is no site to stay on).
 */

const crypto = require("crypto");
const {db, FieldValue} = require("../config.js");
const {extractWebsite} = require("../ingestion/webExtraction");
const {extractPdf} = require("../ingestion/pdfExtraction");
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
// How long a draft waiting for the user's details can be finished.
const DRAFT_TTL_MS = 60 * 60 * 1000;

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
 * @param {{sourceUrl: string|null, file?: {name: string, sha256: string}|null,
 *   pageTitle: string, courseName: string|null}} source Either sourceUrl
 *   (a web page or PDF link) or file (an uploaded PDF).
 * @return {Array<Object>}
 */
function toImportItems(assignments, {sourceUrl, file = null, pageTitle, courseName}) {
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
      id: file ? `pdf_${hashId(file.sha256, idKey)}` : `web_${hashId(sourceUrl, idKey)}`,
      title: a.title,
      dueAt: a.dueAt,
      type: a.type,
      source: file ? "pdf" : "website",
      sourceUrl: file ? null : sourceUrl,
      courseId: null,
      courseName,
      confidence: a.confidence,
      extraction: {
        pageTitle: pageTitle || null,
        evidence: a.evidence,
        description: a.description,
        dueTimeStated: a.dueTimeStated,
        // Week number the date was worked out from (term start date), or null.
        dueFromWeek: a.dueFromWeek ?? null,
        // Uploaded PDFs: which file the item came from.
        ...(file && {fileName: file.name, fileSha256: file.sha256}),
      },
    };
  });
}

/**
 * One LLM call over `pages` (main page first).
 *
 * @return {Promise<{raw: string, parsed: Object, truncated: boolean}>}
 */
async function askLlm({pages, links, timeZone, termStart, apiKey, model, llm}) {
  let truncated = false;
  const promptPages = pages.map((page) => {
    const result = toPageText(page);
    truncated = truncated || result.truncated;
    return {url: page.sourceUrl || "(uploaded PDF file)", title: page.title, text: result.text};
  });
  const raw = await llm({
    apiKey,
    model,
    userPrompt: buildUserPrompt({pages: promptPages, links, today: todayIn(timeZone), termStart}),
  });
  return {raw, parsed: parseLlmResponse(raw, {timeZone, termStart}), truncated};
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
 * @param {string|null} [args.termStart] YYYY-MM-DD; turns week numbers into dates.
 * @param {string} args.apiKey
 * @param {string} [args.model]
 * @param {Function} [args.fetchPage] Injectable for offline tests only.
 * @param {Function} [args.llm] Injectable for offline tests only.
 * @return {Promise<{raw: string, parsed: Object, extraPages: Array<Object>,
 *   warnings: string[]}>} raw is the LLM answer `parsed` came from.
 */
async function findAssignments(page, {
  timeZone, termStart = null, apiKey, model = DEFAULT_MODEL, fetchPage = extractWebsite, llm = callGemini,
}) {
  // Uploaded files have no site whose pages could be read.
  const links = page.sourceUrl ? candidateLinks(page) : [];
  const first = await askLlm({pages: [page], links, timeZone, termStart, apiKey, model, llm});
  let {raw, parsed, truncated} = first;
  let extraPages = [];
  const warnings = [];

  if (parsed.followLinks.length && links.length) {
    const pages = await readRequestedPages(page, links, parsed.followLinks, fetchPage);
    if (!pages.length) {
      warnings.push("Gather couldn't open the linked pages it needed, so some dates may be missing.");
    } else {
      try {
        const second = await askLlm({
          pages: [page, ...pages], links: [], timeZone, termStart, apiKey, model, llm,
        });
        ({raw, parsed} = second);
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
  return {raw, parsed, extraPages, warnings};
}

/**
 * What the user needs to be asked for: the course name if neither they nor
 * the pages gave one, and the term start date if some items are dated only
 * by week number. Nothing is asked when no items were found.
 *
 * @param {Object} parsed From parseLlmResponse().
 * @param {{courseName: string|null, termStart: string|null}} given
 * @return {{courseName: boolean, termStart: boolean}}
 */
function missingDetails(parsed, {courseName, termStart}) {
  const found = parsed.assignments.length > 0;
  return {
    courseName: found && !courseName && !parsed.courseName,
    termStart: found && !termStart && parsed.assignments.some((a) => !a.dueAt && a.dueWeek !== null),
  };
}

function draftsCollection(uid) {
  return db.collection("users").doc(uid).collection("websiteImportDrafts");
}

/**
 * Saves the items of an LLM answer for review and builds the response.
 *
 * @param {string} uid
 * @param {Object} draft {url, file, pageTitle, pagesRead, warnings}; url is
 *   null for an uploaded PDF, file ({name, sha256}) null for a URL.
 * @param {Object} parsed From parseLlmResponse().
 * @param {{courseName: string|null, termStart: string|null}} details
 * @return {Promise<Object>}
 */
async function saveImport(uid, draft, parsed, {courseName, termStart}) {
  const sourceUrl = draft.url || null;
  const file = draft.file || null;
  const course = courseName || parsed.courseName;
  const items = toImportItems(parsed.assignments,
      {sourceUrl, file, pageTitle: draft.pageTitle, courseName: course});
  const counts = await saveImportedAssignments(uid, items);

  const warnings = [...draft.warnings];
  if (!termStart && parsed.assignments.some((a) => !a.dueAt && a.dueWeek !== null)) {
    warnings.push("Items listed only by week number have no due date, since no term start date was given.");
  } else if (items.some((i) => !i.dueAt)) {
    warnings.push("Some items have no due date on the page.");
  }

  const fromThisSource = file ?
    (a) => a.extraction?.fileSha256 === file.sha256 :
    (a) => a.sourceUrl === sourceUrl;
  const pending = (await getPendingReview(uid)).filter(fromThisSource);
  console.info("Website import", {uid, host: sourceUrl ? new URL(sourceUrl).host : "(upload)", found: items.length,
    dropped: parsed.dropped, extraPages: draft.pagesRead.length, ...counts});

  return {
    source: {
      url: sourceUrl,
      file,
      title: draft.pageTitle,
      courseName: course,
      // Linked pages that were also read to fill in dates.
      pagesRead: draft.pagesRead,
    },
    found: items.length,
    counts,
    warnings,
    assignments: pending,
  };
}

/**
 * Runs the full pipeline for one URL.
 *
 * @param {string} uid Firebase user ID.
 * @param {Object} args
 * @param {string} args.url Page to import.
 * @param {string|null} args.courseName Optional; overrides the page's.
 * @param {string} args.timeZone IANA zone for dates on the page.
 * @param {string|null} [args.termStart] YYYY-MM-DD the term starts, from
 *   the user; used for items the page dates only by week number.
 * @param {string} args.apiKey Gemini API key.
 * @return {Promise<Object>} Summary plus the items now awaiting review; or,
 *   if details are missing (see missingDetails), {needsDetails, draftId,
 *   source} and nothing saved yet: pass draftId to finishWebsiteImport().
 */
async function importAssignmentsFromWebsite(uid, {url, courseName, timeZone, termStart = null, apiKey}) {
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
    throw new WebsiteImportError(page.sourceType === "pdf" ?
      "No readable text was found in that PDF. It may be a scan; try a PDF with selectable text." :
      "No readable text was found on that page. It may need a sign-in or JavaScript to load.", 422);
  }
  return importPage(uid, page, {url: page.requestedUrl, file: null},
      {courseName, timeZone, termStart, apiKey});
}

/**
 * Runs the pipeline for an uploaded PDF (e.g. a syllabus saved from a
 * page Gather can't open itself).
 *
 * @param {string} uid Firebase user ID.
 * @param {Object} args
 * @param {Buffer} args.pdf File contents.
 * @param {string} args.fileName Shown to the user; not trusted for anything.
 * @param {string|null} args.courseName
 * @param {string} args.timeZone
 * @param {string|null} [args.termStart]
 * @param {string} args.apiKey
 * @return {Promise<Object>} As importAssignmentsFromWebsite(); source.url is
 *   null and source.file is {name, sha256}.
 */
async function importAssignmentsFromPdf(uid, {pdf, fileName, courseName, timeZone, termStart = null, apiKey}) {
  await reserveDailyImport(uid);

  let page;
  try {
    page = await extractPdf(pdf, {fileName});
  } catch (error) {
    // extractPdf's errors are written for users.
    throw new WebsiteImportError(`Couldn't read that PDF: ${error.message}`, 422);
  }
  if (!page.hasText) {
    throw new WebsiteImportError(
        "No readable text was found in that PDF. It may be a scan; try a PDF with selectable text.", 422);
  }
  const file = {name: fileName, sha256: crypto.createHash("sha256").update(pdf).digest("hex")};
  return importPage(uid, page, {url: null, file}, {courseName, timeZone, termStart, apiKey});
}

/**
 * The shared part of an import, once the source has been read.
 *
 * @param {string} uid
 * @param {Object} page From extractWebsite() or extractPdf().
 * @param {{url: string|null, file: Object|null}} source
 * @param {Object} options {courseName, timeZone, termStart, apiKey}
 * @return {Promise<Object>}
 */
async function importPage(uid, page, {url, file}, {courseName, timeZone, termStart, apiKey}) {
  const {raw, parsed, extraPages, warnings} = await findAssignments(page, {
    timeZone, termStart, apiKey, model: process.env.GEMINI_MODEL || DEFAULT_MODEL,
  });

  const draft = {
    url,
    file,
    pageTitle: page.title || null,
    pagesRead: extraPages.map((p) => ({url: p.sourceUrl, title: p.title || null})),
    warnings: [...(page.sourceType === "pdf" ? page.warnings : []), ...warnings],
  };
  const needs = missingDetails(parsed, {courseName, termStart});
  if (!needs.courseName && !needs.termStart) {
    return saveImport(uid, draft, parsed, {courseName, termStart});
  }

  // One draft per page or file, so importing it again replaces the old one.
  const draftId = hashId(url || `pdf:${file.sha256}`);
  await draftsCollection(uid).doc(draftId).set({
    ...draft, raw, timeZone, courseName: courseName || null, termStart: termStart || null,
    createdAtMs: Date.now(),
  });
  return {
    needsDetails: needs,
    draftId,
    source: {url: draft.url, file: draft.file, title: draft.pageTitle,
      courseName: courseName || parsed.courseName, pagesRead: draft.pagesRead},
  };
}

/**
 * Saves the items of a draft from importAssignmentsFromWebsite() with the
 * details the user gave (either may be null if they skipped it).
 *
 * @param {string} uid Firebase user ID.
 * @param {Object} args
 * @param {string} args.draftId From the import's response.
 * @param {string|null} args.courseName
 * @param {string|null} args.termStart YYYY-MM-DD.
 * @return {Promise<Object>} Same shape as a completed import.
 */
async function finishWebsiteImport(uid, {draftId, courseName, termStart}) {
  const ref = draftsCollection(uid).doc(draftId);
  const snap = await ref.get();
  if (!snap.exists || Date.now() - snap.data().createdAtMs > DRAFT_TTL_MS) {
    if (snap.exists) await ref.delete();
    throw new WebsiteImportError("This import has expired. Please import the page or file again.", 410);
  }
  const draft = snap.data();
  const details = {
    courseName: courseName || draft.courseName || null,
    termStart: termStart || draft.termStart || null,
  };
  const parsed = parseLlmResponse(draft.raw, {timeZone: draft.timeZone, termStart: details.termStart});
  const result = await saveImport(uid, draft, parsed, details);
  await ref.delete();
  return result;
}

module.exports = {
  importAssignmentsFromWebsite,
  importAssignmentsFromPdf,
  finishWebsiteImport,
  WebsiteImportError,
  LlmError,
  DAILY_IMPORT_LIMIT,
  MAX_EXTRA_PAGES,
  // exported for tests
  toImportItems,
  findAssignments,
  missingDetails,
};
