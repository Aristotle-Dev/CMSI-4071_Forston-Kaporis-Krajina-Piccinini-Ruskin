/**
 * Router for importing assignments from websites.
 *
 *   POST /websites/import  [authenticated]  Read a page with the LLM and
 *                                           save its items for review
 *   POST /websites/import-pdf  [authenticated]  Same for an uploaded PDF
 *                                           (raw application/pdf body)
 *   POST /websites/import/finish  [authenticated]  Save an import that
 *                                           asked for the course name or
 *                                           term start date
 *
 * Approving or rejecting the results uses the shared review endpoints:
 *   POST /assignments/review           List items awaiting review
 *   POST /assignments/review/approve   Keep them (final)
 *   POST /assignments/review/reject    Discard them
 */

const express = require("express");
const {authenticate} = require("../middleware/auth");
const {
  importWebsiteHandler,
  importPdfHandler,
  finishWebsiteImportHandler,
  MAX_PDF_BYTES,
} = require("../handlers/websites");

const router = express.Router();

router.post("/import", authenticate, importWebsiteHandler);
router.post("/import/finish", authenticate, finishWebsiteImportHandler);
// In Cloud Functions the body is already read (req.rawBody) and this is a
// no-op; elsewhere (tests, plain Node) it reads the PDF into req.body. The
// handler enforces the exact size limit; this one just stops runaway bodies.
router.post("/import-pdf", authenticate,
    express.raw({type: "application/pdf", limit: MAX_PDF_BYTES + 1024}), importPdfHandler);

module.exports = router;
