/**
 * Router for importing assignments from websites.
 *
 *   POST /websites/import  [authenticated]  Read a page with the LLM and
 *                                           save its items for review
 *
 * Approving or rejecting the results uses the shared review endpoints:
 *   POST /assignments/review           List items awaiting review
 *   POST /assignments/review/approve   Keep them (final)
 *   POST /assignments/review/reject    Discard them
 */

const express = require("express");
const {authenticate} = require("../middleware/auth");
const {importWebsiteHandler} = require("../handlers/websites");

const router = express.Router();

router.post("/import", authenticate, importWebsiteHandler);

module.exports = router;
