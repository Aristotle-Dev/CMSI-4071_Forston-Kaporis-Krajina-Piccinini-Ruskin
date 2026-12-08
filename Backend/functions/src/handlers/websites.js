const {geminiApiKey} = require("../params");
const {isValidTimeZone, parseDateOnly} = require("../ingestion/llmExtraction");
const {
  importAssignmentsFromWebsite,
  finishWebsiteImport,
  WebsiteImportError,
  LlmError,
} = require("../helpers/websiteImport");

// LMU's zone, used when the browser doesn't send a valid one.
const DEFAULT_TIME_ZONE = "America/Los_Angeles";
const MAX_URL_LENGTH = 2048;
const MAX_COURSE_NAME = 120;
const DRAFT_ID = /^[0-9a-f]{32}$/;

/**
 * Reads the optional courseName and termStart from a request body.
 *
 * @param {Object} body
 * @return {{error?: string, courseName?: string|null, termStart?: string|null}}
 */
function readDetails({courseName, termStart}) {
  if (courseName !== undefined && courseName !== null &&
      (typeof courseName !== "string" || courseName.length > MAX_COURSE_NAME)) {
    return {error: `Course name must be at most ${MAX_COURSE_NAME} characters.`};
  }
  if (termStart !== undefined && termStart !== null && termStart !== "" && !parseDateOnly(termStart)) {
    return {error: "Term start date must be a valid date (YYYY-MM-DD)."};
  }
  return {courseName: courseName?.trim() || null, termStart: termStart ? termStart.trim() : null};
}

/**
 * Sends a pipeline error to the client.
 */
function sendError(res, error) {
  if (error instanceof WebsiteImportError || error instanceof LlmError) {
    return res.status(error.status).json({error: error.message});
  }
  console.error("❌ Website import failed:", error);
  return res.status(500).json({error: "Failed to import assignments from that page."});
}

/**
 * POST /websites/import
 *
 * Body: {url, courseName?, timeZone?, termStart?}
 *   url        Public http(s) page listing assignments (syllabus, schedule).
 *   courseName Optional label for the items; otherwise the page's course.
 *   timeZone   IANA zone for times on the page (the browser's zone).
 *   termStart  Optional YYYY-MM-DD the term starts; items the page dates
 *              only by week ("Week 5") get a date counted from it.
 *
 * Reads the page, asks the LLM for assignments, and saves them as
 * pending_review. Responds with what was found and the items now awaiting
 * review; nothing is final until approved via /assignments/review/approve.
 *
 * If the pages don't give the course name, or date items only by week
 * without the term's dates, nothing is saved yet: the response is
 * {needsDetails: {courseName, termStart}, draftId, source}. Ask the user
 * for what is true there, then call POST /websites/import/finish.
 *
 * @param {import("express").Request} req
 * @param {import("express").Response} res
 * @return {Promise<import("express").Response>}
 */
async function importWebsiteHandler(req, res) {
  const uid = req.user?.uid;
  if (!uid) return res.status(401).json({error: "Unauthorized: Missing user authentication"});

  const body = req.body || {};
  const {url, timeZone} = body;
  if (typeof url !== "string" || !url.trim() || url.length > MAX_URL_LENGTH) {
    return res.status(400).json({error: "Enter the web address (URL) of a page to import."});
  }
  const details = readDetails(body);
  if (details.error) return res.status(400).json({error: details.error});

  try {
    const result = await importAssignmentsFromWebsite(uid, {
      url: url.trim(),
      courseName: details.courseName,
      timeZone: isValidTimeZone(timeZone) ? timeZone : DEFAULT_TIME_ZONE,
      termStart: details.termStart,
      apiKey: geminiApiKey.value(),
    });
    return res.status(200).json(result);
  } catch (error) {
    return sendError(res, error);
  }
}

/**
 * POST /websites/import/finish
 *
 * Body: {draftId, courseName?, termStart?}
 *   draftId    From an import that answered with needsDetails.
 *   courseName, termStart  As for /websites/import; leave out to skip.
 *
 * Saves that import's items for review, using the details given. Responds
 * like a completed /websites/import. No LLM call; not counted against the
 * daily import limit.
 *
 * @param {import("express").Request} req
 * @param {import("express").Response} res
 * @return {Promise<import("express").Response>}
 */
async function finishWebsiteImportHandler(req, res) {
  const uid = req.user?.uid;
  if (!uid) return res.status(401).json({error: "Unauthorized: Missing user authentication"});

  const body = req.body || {};
  if (typeof body.draftId !== "string" || !DRAFT_ID.test(body.draftId)) {
    return res.status(400).json({error: "Missing or invalid draftId."});
  }
  const details = readDetails(body);
  if (details.error) return res.status(400).json({error: details.error});

  try {
    const result = await finishWebsiteImport(uid, {draftId: body.draftId, ...details});
    return res.status(200).json(result);
  } catch (error) {
    return sendError(res, error);
  }
}

module.exports = {importWebsiteHandler, finishWebsiteImportHandler};
