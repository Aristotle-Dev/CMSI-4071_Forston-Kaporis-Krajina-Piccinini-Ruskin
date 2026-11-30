/**
 * Express handlers for the Brightspace OAuth integration.
 *
 * Main endpoints (full list in ../routes/brightspaceRouter.js):
 *
 *   POST /brightspace/connect     — Start the OAuth flow (returns authorize URL)
 *   GET  /brightspace/callback    — Brightspace redirects here after user consent
 *   POST /brightspace/disconnect  — Revoke tokens + delete all Brightspace data
 *   GET  /brightspace/status      — Check if user has an active connection
 *   POST /brightspace/sync        — Save found items as assignments for review
 *   POST /brightspace/courses/:orgUnitId/sync — Same, for one course
 *
 * Flow overview:
 *
 *   ┌──────────┐     POST /connect      ┌─────────────────┐
 *   │  Gather  │ ──────────────────────► │  Backend (here) │
 *   │ Frontend │ ◄────────────────────── │  generates PKCE  │
 *   └──────────┘   { authorizeUrl }      │  stores verifier │
 *        │                               └─────────────────┘
 *        │  User opens authorizeUrl
 *        ▼
 *   ┌──────────────┐   code + state    ┌─────────────────┐
 *   │  Brightspace │ ────────────────► │  GET /callback  │
 *   │  (LMU)       │                   │  exchanges code  │
 *   └──────────────┘                   │  encrypts tokens │
 *                                      │  stores in DB    │
 *                                      └─────────────────┘
 */

const {
  generateCodeVerifier,
  generateCodeChallenge,
  generateState,
} = require("../helpers/crypto");

const {
  savePendingAuth,
  saveTokens,
  getRefreshToken,
  isConnected,
  clearBrightspaceData,
} = require("../helpers/brightspaceTokens");

const {
  buildAuthorizeUrl,
  exchangeCodeForTokens,
  revokeToken,
} = require("../helpers/brightspaceClient");

const {logBrightspaceEvent} = require("../helpers/auditLog");

const {
  BrightspaceApiError,
  getAccessToken,
  fetchMyCourses,
  courseWindow,
  fetchCourseAssignments,
  fetchAssignmentsForCourses,
} = require("../helpers/brightspaceApi");

const {getAssignmentsCollection} = require("../helpers/assignments");
const {saveImportedAssignments, getPendingReview} = require("../helpers/assignmentReview");

// ---------------------------------------------------------------------------
// POST /brightspace/connect
// ---------------------------------------------------------------------------

/**
 * Initiates the Brightspace OAuth flow.
 *
 * The frontend calls this endpoint (with the user's Firebase Auth token).
 * We generate PKCE values, store them in Firestore for the callback, and
 * return the Brightspace authorization URL for the frontend to open.
 *
 * Why doesn't the backend redirect directly?
 *   Because the frontend might be a mobile app or SPA that needs to open
 *   the URL in a system browser or in-app browser.  Returning the URL
 *   gives the frontend control over how to present it.
 *
 * Body: `{reconnect: true}` restarts the flow for a connected user whose
 * Brightspace session expired. Unlike disconnecting first, this keeps
 * their assignments.
 *
 * @param {import("express").Request} req Express request.
 * @param {import("express").Response} res Express response.
 * @return {Promise<import("express").Response>}
 */
async function connectHandler(req, res) {
  try {
    const uid = req.user?.uid;
    if (!uid) {
      return res.status(401).json({error: "Unauthorized"});
    }

    // Check if already connected
    const reconnect = req.body?.reconnect === true;
    if (!reconnect && await isConnected(uid)) {
      return res.status(409).json({
        error: "Brightspace is already connected. Send reconnect: true to sign in again.",
      });
    }

    // 1. Generate PKCE pair
    const codeVerifier = generateCodeVerifier();
    const codeChallenge = generateCodeChallenge(codeVerifier);

    // 2. Generate anti-CSRF state
    const state = generateState();

    // 3. Persist verifier + state so the callback can retrieve them
    await savePendingAuth(uid, codeVerifier, state);

    // 4. Build the URL and return it to the frontend
    const authorizeUrl = buildAuthorizeUrl(state, codeChallenge);

    await logBrightspaceEvent({uid, action: "connect_started"});

    return res.status(200).json({authorizeUrl});
  } catch (error) {
    console.error("❌ Error starting Brightspace OAuth:", error);
    await logBrightspaceEvent({
      action: "connect_started", outcome: "failure",
      details: {message: String(error.message).slice(0, 200)},
    });
    return res.status(500).json({error: "Failed to start Brightspace connection"});
  }
}

// ---------------------------------------------------------------------------
// GET /brightspace/callback
// ---------------------------------------------------------------------------

/**
 * Handles the OAuth callback from Brightspace.
 *
 * After the user grants consent, Brightspace redirects their browser to
 * this endpoint with `?code=...&state=...`.  We:
 *
 *   1. Verify the state matches what we stored (anti-CSRF).
 *   2. Retrieve the PKCE verifier from Firestore (and delete it).
 *   3. Exchange the authorization code + verifier for tokens.
 *   4. Encrypt and store the refresh token.
 *   5. Redirect the user back to the Gather app.
 *
 * Note: This endpoint is NOT behind the `authenticate` middleware because
 * it's called by a browser redirect from Brightspace, not by the frontend
 * with a Bearer token.  Instead, the user identity comes from the state
 * parameter, which maps back to a specific user's pending auth.
 *
 * SECURITY: The state parameter is a cryptographically random value that
 * was generated server-side and stored per-user.  An attacker cannot forge
 * it, so this is safe.
 *
 * @param {import("express").Request} req Express request.
 * @param {import("express").Response} res Express response.
 * @return {Promise<import("express").Response>}
 */
async function callbackHandler(req, res) {
  let uid = null; // known once the state is matched; used in failure logs
  try {
    const {code, state, error: oauthError} = req.query;

    // Handle user denial or Brightspace errors
    if (oauthError) {
      console.error("Brightspace OAuth error:", oauthError);
      await logBrightspaceEvent({
        action: "connect_failed", outcome: "failure",
        details: {reason: String(oauthError).slice(0, 100)},
      });
      // TODO: Replace with your app's frontend URL
      return res.redirect(`${getAppUrl()}/brightspace/error?reason=${oauthError}`);
    }

    if (!code || !state) {
      await logBrightspaceEvent({
        action: "connect_failed", outcome: "failure", details: {reason: "missing_code_or_state"},
      });
      return res.status(400).json({error: "Missing code or state parameter"});
    }

    // We need to find which user this state belongs to.
    // Since the callback doesn't have a Bearer token, we look up the
    // pending auth by state across all users.
    const pendingResult = await findPendingAuthByState(state);

    if (!pendingResult) {
      await logBrightspaceEvent({
        action: "connect_failed", outcome: "failure", details: {reason: "invalid_state"},
      });
      return res.status(400).json({
        error: "Invalid or expired state parameter. Please try connecting again.",
      });
    }

    uid = pendingResult.uid;
    const {codeVerifier} = pendingResult;

    // Exchange the code for tokens (the HTTP call is audit-logged inside)
    const tokens = await exchangeCodeForTokens(code, codeVerifier, uid);

    // Encrypt and store the refresh token
    await saveTokens(uid, tokens.refreshToken);
    await logBrightspaceEvent({uid, action: "connect_completed"});

    // Redirect back to the app with a success indicator
    // TODO: Replace with your app's frontend URL
    return res.redirect(`${getAppUrl()}/brightspace/success`);
  } catch (error) {
    console.error("❌ Error in Brightspace callback:", error);

    await logBrightspaceEvent({
      uid: uid || "unknown",
      action: "connect_failed", outcome: "failure",
      details: {reason: "token_exchange_failed", message: String(error.message).slice(0, 200)},
    });

    // TODO: Replace with your app's frontend URL
    return res.redirect(`${getAppUrl()}/brightspace/error?reason=token_exchange_failed`);
  }
}

// ---------------------------------------------------------------------------
// POST /brightspace/disconnect
// ---------------------------------------------------------------------------

/**
 * Disconnects Brightspace and deletes all associated data.
 *
 * Per ITS requirements #2 and #4:
 *   - Revoke the tokens at Brightspace so they can't be used again.
 *   - Delete all stored tokens from our database.
 *   - Delete all Brightspace-sourced assignments.
 *
 * The user can also revoke from Brightspace's side (My Settings >
 * Account Settings > Application Settings > Remove App), but this
 * endpoint handles it from within Gather.
 *
 * @param {import("express").Request} req Express request.
 * @param {import("express").Response} res Express response.
 * @return {Promise<import("express").Response>}
 */
async function disconnectHandler(req, res) {
  try {
    const uid = req.user?.uid;
    if (!uid) {
      return res.status(401).json({error: "Unauthorized"});
    }

    // 1. Retrieve the refresh token so we can revoke it at Brightspace
    const refreshToken = await getRefreshToken(uid);
    if (refreshToken) {
      try {
        await revokeToken(refreshToken, uid);
      } catch (revokeError) {
        // Log but don't fail — we still want to clean up locally
        console.error("⚠️ Token revocation failed:", revokeError);
      }
    }

    // 2. Delete all Brightspace auth data from Firestore
    await clearBrightspaceData(uid);

    // 3. Delete all Brightspace-sourced assignments for this user
    const deletedAssignments = await deleteBrightspaceAssignments(uid);

    await logBrightspaceEvent({
      uid, action: "disconnected",
      details: {tokenRevoked: !!refreshToken, deletedAssignments},
    });

    return res.status(200).json({
      message: "Brightspace disconnected. All associated data has been deleted.",
    });
  } catch (error) {
    console.error("❌ Error disconnecting Brightspace:", error);
    await logBrightspaceEvent({
      action: "disconnected", outcome: "failure",
      details: {message: String(error.message).slice(0, 200)},
    });
    return res.status(500).json({error: "Failed to disconnect Brightspace"});
  }
}

// ---------------------------------------------------------------------------
// GET /brightspace/status
// ---------------------------------------------------------------------------

/**
 * Returns whether the user currently has Brightspace connected.
 *
 * The frontend can call this to decide whether to show a "Connect" or
 * "Disconnect" button.
 *
 * @param {import("express").Request} req Express request.
 * @param {import("express").Response} res Express response.
 * @return {Promise<import("express").Response>}
 */
async function statusHandler(req, res) {
  try {
    const uid = req.user?.uid;
    if (!uid) {
      return res.status(401).json({error: "Unauthorized"});
    }

    const connected = await isConnected(uid);
    return res.status(200).json({connected});
  } catch (error) {
    console.error("❌ Error checking Brightspace status:", error);
    return res.status(500).json({error: "Failed to check Brightspace status"});
  }
}

// ---------------------------------------------------------------------------
// GET /brightspace/courses
// GET /brightspace/courses/:orgUnitId/assignments
// GET /brightspace/assignments
// ---------------------------------------------------------------------------

/**
 * Lists the user's Brightspace courses.
 * Query: ?activeOnly=true to drop inactive/closed courses.
 */
async function coursesHandler(req, res) {
  try {
    const uid = req.user.uid;
    const token = await getAccessToken(uid);
    const courses = await fetchMyCourses(uid, token, {
      activeOnly: req.query.activeOnly === "true",
    });
    return res.status(200).json({courses});
  } catch (error) {
    return sendBrightspaceError(res, error, "Failed to fetch Brightspace courses");
  }
}

/**
 * Lists due-dated items for one course.
 * Query: ?start=ISO&end=ISO&types=assignment,quiz
 */
async function courseAssignmentsHandler(req, res) {
  try {
    const opts = parseAssignmentQuery(req.query);
    if (opts.error) return res.status(400).json({error: opts.error});
    if (!/^\d+$/.test(req.params.orgUnitId)) {
      return res.status(400).json({error: "orgUnitId must be numeric"});
    }

    const uid = req.user.uid;
    const token = await getAccessToken(uid);
    const assignments = await fetchCourseAssignments(uid, token, req.params.orgUnitId, opts);
    return res.status(200).json({assignments});
  } catch (error) {
    return sendBrightspaceError(res, error, "Failed to fetch Brightspace assignments", {forCourse: true});
  }
}

/**
 * Fetches the user's courses, then the due-dated items in each.
 * Query: ?start=ISO&end=ISO&types=assignment,quiz&activeOnly=true
 */
async function allAssignmentsHandler(req, res) {
  try {
    const opts = parseAssignmentQuery(req.query);
    if (opts.error) return res.status(400).json({error: opts.error});

    const uid = req.user.uid;
    const token = await getAccessToken(uid); // one refresh for the whole sync
    const courses = await fetchMyCourses(uid, token, {
      activeOnly: req.query.activeOnly === "true",
    });
    const {assignments, errors} = await fetchAssignmentsForCourses(uid, token, courses, opts);
    return res.status(200).json({courses, assignments, errors});
  } catch (error) {
    return sendBrightspaceError(res, error, "Failed to fetch Brightspace assignments");
  }
}

// ---------------------------------------------------------------------------
// POST /brightspace/sync
// ---------------------------------------------------------------------------

/**
 * Fetches the user's Brightspace assignments, quizzes and discussions and
 * saves them as Gather assignments. New items (and changes to approved
 * ones) go into the review queue (`reviewStatus: "pending_review"`); the
 * user finalizes them via POST /assignments/review/approve or /reject.
 *
 * Body or query (all optional): start, end (ISO dates), types
 * (e.g. "assignment,quiz,discussion"), activeOnly (true/false).
 *
 * Courses that fail to load are reported in `errors` and their existing
 * assignments are left untouched.
 *
 * @param {import("express").Request} req Express request.
 * @param {import("express").Response} res Express response.
 * @return {Promise<import("express").Response>}
 */
async function syncHandler(req, res) {
  const uid = req.user.uid;
  try {
    const params = {...req.query, ...(req.body || {})};
    const opts = parseAssignmentQuery(params);
    if (opts.error) return res.status(400).json({error: opts.error});

    const token = await getAccessToken(uid); // one refresh for the whole sync
    const courses = await fetchMyCourses(uid, token, {
      activeOnly: params.activeOnly === true || params.activeOnly === "true",
    });
    const {assignments, errors} = await fetchAssignmentsForCourses(uid, token, courses, opts);
    const counts = await saveImportedAssignments(uid, assignments);

    await logBrightspaceEvent({
      uid, action: "sync_completed",
      details: {found: assignments.length, courseErrors: errors.length, ...counts},
    });

    return res.status(200).json({
      found: assignments.length,
      ...counts,
      // Items now awaiting the user's review because of this sync.
      needsReview: counts.created + counts.changed,
      errors,
    });
  } catch (error) {
    await logBrightspaceEvent({
      uid, action: "sync_completed", outcome: "failure",
      details: {message: String(error.message).slice(0, 200)},
    });
    return sendBrightspaceError(res, error, "Failed to sync Brightspace assignments");
  }
}

// ---------------------------------------------------------------------------
// POST /brightspace/courses/:orgUnitId/sync
// ---------------------------------------------------------------------------

/**
 * Same as syncHandler, but for one course. Also returns that course's
 * items awaiting review (including any left over from earlier syncs), so
 * the frontend can show them right away.
 *
 * Looks a year either side of today unless start/end are given. Body or
 * query (all optional): start, end (ISO dates), types.
 *
 * @param {import("express").Request} req Express request.
 * @param {import("express").Response} res Express response.
 * @return {Promise<import("express").Response>}
 */
async function courseSyncHandler(req, res) {
  const uid = req.user.uid;
  const {orgUnitId} = req.params;
  if (!/^\d+$/.test(orgUnitId)) {
    return res.status(400).json({error: "orgUnitId must be numeric"});
  }

  try {
    const opts = parseAssignmentQuery({...req.query, ...(req.body || {})});
    if (opts.error) return res.status(400).json({error: opts.error});

    const token = await getAccessToken(uid);
    const found = await fetchCourseAssignments(uid, token, orgUnitId, {...courseWindow(), ...opts});
    const counts = await saveImportedAssignments(uid, found);
    const assignments = await getPendingReview(uid, orgUnitId);

    await logBrightspaceEvent({
      uid, action: "course_sync_completed",
      details: {orgUnitId, found: found.length, ...counts},
    });

    return res.status(200).json({found: found.length, ...counts, assignments});
  } catch (error) {
    await logBrightspaceEvent({
      uid, action: "course_sync_completed", outcome: "failure",
      details: {orgUnitId, message: String(error.message).slice(0, 200)},
    });
    return sendBrightspaceError(res, error, "Failed to sync this Brightspace course", {forCourse: true});
  }
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Parses ?start, ?end and ?types into options for fetchCourseAssignments.
 *
 * @param {Object} query Express req.query.
 * @return {Object} Options, or {error} if invalid.
 */
function parseAssignmentQuery(query) {
  const opts = {};
  for (const [param, key] of [["start", "startDateTime"], ["end", "endDateTime"]]) {
    if (query[param]) {
      const d = new Date(query[param]);
      if (isNaN(d.getTime())) return {error: `Invalid ${param} date`};
      opts[key] = d.toISOString();
    }
  }
  if (opts.startDateTime && opts.endDateTime && opts.startDateTime > opts.endDateTime) {
    return {error: "start must be before end"};
  }
  if (query.types) {
    opts.types = String(query.types).split(",").map((t) => t.trim()).filter(Boolean);
  }
  return opts;
}

/**
 * Maps Brightspace errors to HTTP responses. 401/403 from Brightspace
 * become 401 so the frontend knows to show "Reconnect Brightspace".
 *
 * For single-course requests (forCourse), 403/404 only means that course
 * isn't available to the user, so reconnecting wouldn't help.
 */
function sendBrightspaceError(res, error, fallbackMessage, {forCourse = false} = {}) {
  console.error(`❌ ${fallbackMessage}:`, error);
  if (error instanceof BrightspaceApiError) {
    if (forCourse && (error.status === 403 || error.status === 404)) {
      return res.status(error.status).json({error: "You don't have access to this course in Brightspace"});
    }
    if (error.status === 503) {
      return res.status(503).json({error: "Brightspace is temporarily unavailable; try again shortly"});
    }
    if (error.status === 401 || error.status === 403) {
      return res.status(401).json({error: error.message, reconnect: true});
    }
    if (error.status === 429) {
      return res.status(503).json({error: "Brightspace is rate limiting requests; try again shortly"});
    }
  }
  return res.status(502).json({error: fallbackMessage});
}


/**
 * Finds a pending auth record by its state parameter.
 *
 * Since the callback doesn't carry a Firebase Auth token, we need to
 * look up which user initiated this flow by searching for the matching
 * state value.
 *
 * This queries across all users' pending auth documents.  The state is
 * cryptographically random (128-bit), so collisions are not a concern.
 *
 * @param {string} state The state parameter from the callback.
 * @return {Promise<{uid: string, codeVerifier: string} | null>}
 */
async function findPendingAuthByState(state) {
  const {db} = require("../config.js");

  // Query all users' pending auth docs for the matching state.
  // collectionGroup queries across all subcollections named "brightspaceAuth".
  const snapshot = await db.collectionGroup("brightspaceAuth")
      .where("state", "==", state)
      .limit(1)
      .get();

  if (snapshot.empty) {
    return null;
  }

  const doc = snapshot.docs[0];
  const data = doc.data();

  // Extract the uid from the document path: users/{uid}/brightspaceAuth/pending
  const uid = doc.ref.parent.parent.id;

  // Delete the pending doc (single-use)
  await doc.ref.delete();

  return {
    uid,
    codeVerifier: data.codeVerifier,
  };
}

/**
 * Deletes all assignments sourced from Brightspace for a user.
 *
 * Looks for assignments where source === "brightspace" and deletes them
 * in a batch.
 *
 * @param {string} uid Firebase user ID.
 * @return {Promise<number>} Number of assignments deleted.
 */
async function deleteBrightspaceAssignments(uid) {
  const {db} = require("../config.js");
  const assignmentsRef = getAssignmentsCollection(uid);

  const snapshot = await assignmentsRef
      .where("source", "==", "brightspace")
      .get();

  if (snapshot.empty) {
    return 0;
  }

  const batch = db.batch();
  snapshot.docs.forEach((doc) => batch.delete(doc.ref));
  await batch.commit();

  return snapshot.size;
}

/**
 * Returns the frontend app URL for redirects after OAuth callback.
 *
 * @return {string} App URL.
 */
function getAppUrl() {
  // TODO: Set this to your actual frontend URL
  return process.env.APP_URL || "http://localhost:3000";
}

module.exports = {
  connectHandler,
  callbackHandler,
  disconnectHandler,
  statusHandler,
  coursesHandler,
  courseAssignmentsHandler,
  allAssignmentsHandler,
  syncHandler,
  courseSyncHandler,
};
