/**
 * Manual test page for the Brightspace integration, served by the API:
 *
 *   GET /brightspace-tester
 *   → https://us-central1-gather-0.cloudfunctions.net/api/brightspace-tester
 *
 * Sign in with a Firebase email/password account, then use buttons to
 * call connect / status / courses / assignments / disconnect. Being on the
 * same origin as the API means no CORS setup is needed.
 *
 * Only mounted when ENABLE_BRIGHTSPACE_TESTER=true (see ../app.js). The
 * page holds no secrets: it calls the same public endpoints any client
 * can, with the signed-in user's own token.
 */

const fs = require("fs");
const path = require("path");
const express = require("express");

const PAGE_PATH = path.join(__dirname, "..", "tester", "brightspaceTester.html");

const router = express.Router();

router.get("/", (req, res) => {
  const config = {
    // Public Firebase Web API key (optional; the page asks for it if blank).
    apiKey: process.env.GATHER_WEB_API_KEY || "",
    // Shown on the page so you can confirm lmutest vs. production.
    brightspaceBaseUrl: process.env.BRIGHTSPACE_BASE_URL || "",
  };
  const json = JSON.stringify(config).replace(/</g, "\\u003c");
  const html = fs.readFileSync(PAGE_PATH, "utf8").replace("/*__TESTER_CONFIG__*/null", json);

  res.set("Cache-Control", "no-store");
  res.type("html").send(html);
});

module.exports = router;
