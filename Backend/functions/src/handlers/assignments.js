const {
  createAssignment,
  getAssignments,
  updateAssignment,
  deleteAssignment,
} = require("../helpers/assignments");
const {
  REVIEW_STATUS,
  ReviewError,
  isFinalized,
  serializeAssignment,
  getPendingReview,
  approveAssignment,
  rejectAssignment,
} = require("../helpers/assignmentReview");

// Fields managed only by the review workflow / Brightspace sync. Clients
// can't set them through create or patch, so nothing skips review.
const REVIEW_MANAGED_FIELDS = [
  "reviewStatus", "reviewReason", "pendingChanges", "brightspaceSnapshot",
  "reviewedAt", "lastSyncedAt", "brightspace", "extraction",
];

// Max assignments per bulk approve/reject request.
const MAX_REVIEW_BATCH = 100;

// CREATE assignment
//
// Upload an assignment of shape:
//
// title
// courseId
// dueAt (nullable)
// type
// source
// sourceUrl
// status
// confidence
//
/**
 * Express handler to create a new assignment.
 *
 * @param {import("express").Request} req Express request object.
 * @param {import("express").Response} res Express response object.
 * @return {Promise<import("express").Response>}
 */
async function createAssignmentHandler(req, res) {
  try {
    const assignment = req.body;
    const uid = req.user?.uid;

    if (!uid) {
      return res.status(401).json({error: "Unauthorized: Missing user authentication"});
    }

    if (!assignment || typeof assignment !== "object") {
      return res.status(400).json({error: "Invalid request payload"});
    }

    if (!assignment.title || typeof assignment.title !== "string" || !assignment.title.trim()) {
      return res.status(400).json({error: "Missing required field: title"});
    }

    // The user created it themselves, so it doesn't need review.
    for (const field of REVIEW_MANAGED_FIELDS) delete assignment[field];
    const createdAssignment = await createAssignment(uid, {
      ...assignment,
      reviewStatus: REVIEW_STATUS.APPROVED,
    });

    return res.status(201).json({
      message: "Assignment created successfully",
      id: createdAssignment.id,
      assignment: createdAssignment,
    });
  } catch (error) {
    console.error("❌ Error creating assignment:", error);
    return res.status(500).json({error: "Failed to create assignment"});
  }
}

/**
 * Express handler to read the authenticated user's finalized (approved)
 * assignments, with dates as ISO strings. New imports awaiting review and
 * rejected items are left out unless the body has
 * `includeUnreviewed: true`. Approved items whose Brightspace change is
 * awaiting review stay in the list with their approved values.
 *
 * @param {import("express").Request} req Express request object.
 * @param {import("express").Response} res Express response object.
 * @return {Promise<import("express").Response>}
 */
async function readAssignmentHandler(req, res) {
  try {
    const uid = req.user?.uid;
    if (!uid) {
      return res.status(401).json({error: "Unauthorized: Missing user authentication"});
    }

    const includeUnreviewed = req.body?.includeUnreviewed === true;
    const all = await getAssignments(uid);
    const assignments = (includeUnreviewed ? all : all.filter(isFinalized))
        .map((a) => serializeAssignment(a.id, a));
    return res.status(200).json({assignments});
  } catch (error) {
    console.error("❌ Error fetching assignments:", error);
    return res.status(500).json({error: "Failed to fetch assignments"});
  }
}

/**
 * Express handler to update an assignment for the authenticated user.
 *
 * @param {import("express").Request} req Express request object.
 * @param {import("express").Response} res Express response object.
 * @return {Promise<import("express").Response>}
 */
async function patchAssignmentHandler(req, res) {
  try {
    const uid = req.user?.uid;
    if (!uid) {
      return res.status(401).json({error: "Unauthorized: Missing user authentication"});
    }

    const assignmentId = req.body?.id;
    if (!assignmentId) {
      return res.status(400).json({error: "Missing required assignment identifier (id)"});
    }

    const updates = {...req.body};
    delete updates.id;
    delete updates.userId;
    for (const field of REVIEW_MANAGED_FIELDS) delete updates[field];

    await updateAssignment(uid, assignmentId, updates);
    return res.status(200).json({message: "Assignment updated successfully"});
  } catch (error) {
    // Firestore's NOT_FOUND (gRPC code 5): no such assignment for this user.
    if (error.code === 5) {
      return res.status(404).json({error: "Assignment not found"});
    }
    console.error("❌ Error updating assignment:", error);
    return res.status(500).json({error: "Failed to update assignment"});
  }
}

/**
 * Express handler to delete an assignment for the authenticated user.
 *
 * @param {import("express").Request} req Express request object.
 * @param {import("express").Response} res Express response object.
 * @return {Promise<import("express").Response>}
 */
async function deleteAssignmentHandler(req, res) {
  try {
    const uid = req.user?.uid;
    if (!uid) {
      return res.status(401).json({error: "Unauthorized: Missing user authentication"});
    }

    const assignmentId = req.body?.id || req.query?.id;
    if (!assignmentId) {
      return res.status(400).json({error: "Missing required assignment identifier (id)"});
    }

    await deleteAssignment(uid, assignmentId);
    return res.status(200).json({message: "Assignment deleted successfully"});
  } catch (error) {
    console.error("❌ Error deleting assignment:", error);
    return res.status(500).json({error: "Deletion failed"});
  }
}

// ---------------------------------------------------------------------------
// Review workflow
// ---------------------------------------------------------------------------

/**
 * Lists assignments awaiting the user's review (new imports, and approved
 * imports that changed in Brightspace).
 *
 * @param {import("express").Request} req Express request object.
 * @param {import("express").Response} res Express response object.
 * @return {Promise<import("express").Response>}
 */
async function listReviewHandler(req, res) {
  try {
    const uid = req.user?.uid;
    if (!uid) {
      return res.status(401).json({error: "Unauthorized: Missing user authentication"});
    }
    const assignments = await getPendingReview(uid);
    return res.status(200).json({assignments});
  } catch (error) {
    console.error("❌ Error fetching review queue:", error);
    return res.status(500).json({error: "Failed to fetch assignments awaiting review"});
  }
}

/**
 * Reads the assignment IDs from a review request: `{id}` or `{ids: [...]}`.
 *
 * @param {Object} body Request body.
 * @return {{ids?: string[], error?: string}}
 */
function parseReviewIds(body) {
  const raw = body?.ids ?? (body?.id !== undefined ? [body.id] : null);
  if (!Array.isArray(raw) || raw.length === 0) {
    return {error: "Provide an assignment id or a non-empty ids array"};
  }
  if (raw.length > MAX_REVIEW_BATCH) {
    return {error: `At most ${MAX_REVIEW_BATCH} assignments per request`};
  }
  if (!raw.every((id) => typeof id === "string" && id.trim() && !id.includes("/"))) {
    return {error: "Each id must be a non-empty string"};
  }
  return {ids: [...new Set(raw.map((id) => id.trim()))]};
}

/**
 * Runs a review action for each ID and collects per-ID results, so one bad
 * ID doesn't fail the whole request.
 *
 * @param {string[]} ids Assignment IDs.
 * @param {function(string): Promise<Object>} action Per-ID action.
 * @return {Promise<{results: Object[], failed: Object[]}>}
 */
async function runReviewAction(ids, action) {
  const settled = await Promise.allSettled(ids.map((id) => action(id)));
  const results = [];
  const failed = [];
  settled.forEach((r, idx) => {
    if (r.status === "fulfilled") {
      results.push(r.value);
    } else {
      if (!(r.reason instanceof ReviewError)) {
        console.error(`❌ Review action failed for ${ids[idx]}:`, r.reason);
      }
      failed.push({
        id: ids[idx],
        status: r.reason?.status || 500,
        error: r.reason instanceof ReviewError ? r.reason.message : "Internal error",
      });
    }
  });
  return {results, failed};
}

/**
 * Sends the response for a review action: 200 if all succeeded, 207 if
 * some did, or the single failure's status if nothing succeeded.
 */
function sendReviewResult(res, key, {results, failed}) {
  if (results.length === 0 && failed.length === 1) {
    return res.status(failed[0].status).json({error: failed[0].error, id: failed[0].id});
  }
  const status = failed.length === 0 ? 200 : 207;
  return res.status(status).json({[key]: results, failed});
}

/**
 * Approves assignments awaiting review.
 *
 * Body: `{id, edits?}` to approve one (optionally correcting title, dueAt,
 * type, courseId or courseName first), or `{ids: [...]}` to approve many
 * as-is.
 *
 * @param {import("express").Request} req Express request object.
 * @param {import("express").Response} res Express response object.
 * @return {Promise<import("express").Response>}
 */
async function approveReviewHandler(req, res) {
  try {
    const uid = req.user?.uid;
    if (!uid) {
      return res.status(401).json({error: "Unauthorized: Missing user authentication"});
    }

    const {ids, error} = parseReviewIds(req.body);
    if (error) return res.status(400).json({error});

    const edits = req.body?.edits;
    if (edits !== undefined && ids.length !== 1) {
      return res.status(400).json({error: "edits can only be sent when approving a single assignment"});
    }

    const outcome = await runReviewAction(ids, (id) => approveAssignment(uid, id, edits));
    return sendReviewResult(res, "approved", outcome);
  } catch (error) {
    console.error("❌ Error approving assignments:", error);
    return res.status(500).json({error: "Failed to approve assignments"});
  }
}

/**
 * Rejects assignments awaiting review. Body: `{id}` or `{ids: [...]}`.
 * New imports become "rejected" (hidden, and not re-imported by later
 * syncs); a rejected change to an approved item just discards the change.
 *
 * @param {import("express").Request} req Express request object.
 * @param {import("express").Response} res Express response object.
 * @return {Promise<import("express").Response>}
 */
async function rejectReviewHandler(req, res) {
  try {
    const uid = req.user?.uid;
    if (!uid) {
      return res.status(401).json({error: "Unauthorized: Missing user authentication"});
    }

    const {ids, error} = parseReviewIds(req.body);
    if (error) return res.status(400).json({error});

    const outcome = await runReviewAction(ids, (id) => rejectAssignment(uid, id));
    return sendReviewResult(res, "rejected", outcome);
  } catch (error) {
    console.error("❌ Error rejecting assignments:", error);
    return res.status(500).json({error: "Failed to reject assignments"});
  }
}

module.exports = {
  listReviewHandler,
  approveReviewHandler,
  rejectReviewHandler,
  createAssignmentHandler,
  readAssignmentHandler,
  patchAssignmentHandler,
  deleteAssignmentHandler,
};
