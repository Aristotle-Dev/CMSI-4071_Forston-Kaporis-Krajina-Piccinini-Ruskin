const {geminiApiKey} = require("../params");
const {isValidTimeZone} = require("../ingestion/llmExtraction");
const {
  importAssignmentsFromWebsite,
  WebsiteImportError,
  LlmError,
} = require("../helpers/websiteImport");

// LMU's zone, used when the browser doesn't send a valid one.
const DEFAULT_TIME_ZONE = "America/Los_Angeles";
const MAX_URL_LENGTH = 2048;
const MAX_COURSE_NAME = 120;

/**
 * POST /websites/import
 *
 * Body: {url, courseName?, timeZone?}
 *   url        Public http(s) page listing assignments (syllabus, schedule).
 *   courseName Optional label for the items; otherwise the page's course.
 *   timeZone   IANA zone for times on the page (the browser's zone).
 *
 * Reads the page, asks the LLM for assignments, and saves them as
 * pending_review. Responds with what was found and the items now awaiting
 * review; nothing is final until approved via /assignments/review/approve.
 *
 * @param {import("express").Request} req
 * @param {import("express").Response} res
 * @return {Promise<import("express").Response>}
 */
async function importWebsiteHandler(req, res) {
  const uid = req.user?.uid;
  if (!uid) return res.status(401).json({error: "Unauthorized: Missing user authentication"});

  const {url, courseName, timeZone} = req.body || {};
  if (typeof url !== "string" || !url.trim() || url.length > MAX_URL_LENGTH) {
    return res.status(400).json({error: "Enter the web address (URL) of a page to import."});
  }
  if (courseName !== undefined && courseName !== null &&
      (typeof courseName !== "string" || courseName.length > MAX_COURSE_NAME)) {
    return res.status(400).json({error: `Course name must be at most ${MAX_COURSE_NAME} characters.`});
  }

  try {
    const result = await importAssignmentsFromWebsite(uid, {
      url: url.trim(),
      courseName: courseName?.trim() || null,
      timeZone: isValidTimeZone(timeZone) ? timeZone : DEFAULT_TIME_ZONE,
      apiKey: geminiApiKey.value(),
    });
    return res.status(200).json(result);
  } catch (error) {
    if (error instanceof WebsiteImportError || error instanceof LlmError) {
      return res.status(error.status).json({error: error.message});
    }
    console.error("❌ Website import failed:", error);
    return res.status(500).json({error: "Failed to import assignments from that page."});
  }
}

module.exports = {importWebsiteHandler};
