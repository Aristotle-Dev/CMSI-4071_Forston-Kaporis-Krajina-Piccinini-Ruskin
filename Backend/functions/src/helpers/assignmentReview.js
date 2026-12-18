/**
 * Review workflow for imported (Brightspace and website) assignments.
 * Website imports (src/helpers/websiteImport.js) reuse the same fields;
 * for them `brightspaceSnapshot` holds the last values read from the page.
 *
 * Imported items are saved to users/{uid}/assignments right away, but they
 * are not "final" until the user approves them. Each assignment carries:
 *
 *   reviewStatus   "pending_review" | "approved" | "rejected"
 *                  (missing on older docs → treated as "approved")
 *   reviewReason   "new"     — first time we saw this item
 *                  "changed" — an approved item changed in Brightspace
 *   pendingChanges For "changed": the new Brightspace values
 *                  ({title?, dueAt?}) waiting to be accepted. The approved
 *                  values stay in place until the user approves.
 *   brightspaceSnapshot  The last values Brightspace reported
 *                  ({title, dueAt}). Syncs compare against this, not the
 *                  user's (possibly edited) values, so a user edit or a
 *                  rejected change is not flagged again on the next sync.
 *
 * Lifecycle:
 *
 *   sync (new item)         → pending_review / new
 *   approve                 → approved
 *   reject                  → rejected (kept so re-syncs don't re-add it)
 *   sync (approved changed) → pending_review / changed (+ pendingChanges)
 *   approve "changed"       → approved, pendingChanges applied
 *   reject "changed"        → approved, pendingChanges discarded
 */

const admin = require("firebase-admin");
const {db, FieldValue} = require("../config.js");
const {getAssignmentsCollection} = require("./assignments");

const REVIEW_STATUS = Object.freeze({
  PENDING: "pending_review",
  APPROVED: "approved",
  REJECTED: "rejected",
});

// Fields the user may set while approving.
const EDITABLE_FIELDS = ["title", "dueAt", "type", "courseId", "courseName"];

// Firestore limits a batch to 500 writes and getAll to a reasonable size.
const CHUNK_SIZE = 400;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Effective review status; docs created before the review flow existed
 * have none and count as approved.
 *
 * @param {Object} data Assignment document data.
 * @return {string}
 */
function reviewStatusOf(data) {
  return data.reviewStatus || REVIEW_STATUS.APPROVED;
}

/**
 * Whether an assignment belongs on the user's dashboard: approved items,
 * plus approved items with a Brightspace change awaiting review (they keep
 * their approved values until the user accepts the change).
 *
 * @param {Object} data Assignment document data.
 * @return {boolean}
 */
function isFinalized(data) {
  const status = reviewStatusOf(data);
  return status === REVIEW_STATUS.APPROVED ||
    (status === REVIEW_STATUS.PENDING && data.reviewReason === "changed");
}

/**
 * Converts a date-like value to a Firestore Timestamp (or null).
 *
 * @param {string|number|Date|null|undefined} value
 * @return {admin.firestore.Timestamp|null}
 */
function toTimestamp(value) {
  if (value === null || value === undefined || value === "") return null;
  if (value instanceof admin.firestore.Timestamp) return value;
  const d = new Date(value);
  return isNaN(d.getTime()) ? null : admin.firestore.Timestamp.fromDate(d);
}

/**
 * Millisecond value of a Timestamp/null, for equality checks.
 *
 * @param {admin.firestore.Timestamp|null} ts
 * @return {number|null}
 */
function millis(ts) {
  return ts ? ts.toMillis() : null;
}

/**
 * Returns the reviewable fields (title, dueAt) that differ between two
 * snapshots. Other Brightspace fields (sourceUrl, courseName, ids) are
 * refreshed silently on every sync.
 *
 * @param {{title: string, dueAt: admin.firestore.Timestamp|null}} prev
 * @param {{title: string, dueAt: admin.firestore.Timestamp|null}} next
 * @return {Object} Changed fields with their new values ({} if none).
 */
function diffSnapshot(prev, next) {
  const changes = {};
  if (!prev) return {...next};
  if ((prev.title || "") !== (next.title || "")) changes.title = next.title;
  if (millis(prev.dueAt) !== millis(next.dueAt)) changes.dueAt = next.dueAt;
  return changes;
}

/**
 * Converts Firestore Timestamps in an assignment to ISO strings so API
 * responses are easy for the frontend to use.
 *
 * @param {string} id Document ID.
 * @param {Object} data Document data.
 * @return {Object}
 */
function serializeAssignment(id, data) {
  const iso = (v) => (v && typeof v.toDate === "function" ? v.toDate().toISOString() : v ?? null);
  const out = {id, ...data, reviewStatus: reviewStatusOf(data)};
  for (const key of ["dueAt", "createdAt", "updatedAt", "reviewedAt", "lastSyncedAt"]) {
    if (key in out) out[key] = iso(out[key]);
  }
  if (out.pendingChanges && "dueAt" in out.pendingChanges) {
    out.pendingChanges = {...out.pendingChanges, dueAt: iso(out.pendingChanges.dueAt)};
  }
  if (out.brightspaceSnapshot) {
    out.brightspaceSnapshot = {...out.brightspaceSnapshot, dueAt: iso(out.brightspaceSnapshot.dueAt)};
  }
  return out;
}

/**
 * Splits an array into chunks.
 *
 * @param {Array} arr
 * @param {number} size
 * @return {Array<Array>}
 */
function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

// ---------------------------------------------------------------------------
// Sync: save fetched Brightspace items into the review queue
// ---------------------------------------------------------------------------

/**
 * Upserts normalized Brightspace items (from fetchAssignmentsForCourses)
 * into the user's assignments, putting new and changed items into review.
 *
 * Item IDs are stable (bs_{orgUnit}_{type}_{entity}), so re-running a sync
 * is idempotent.
 *
 * @param {string} uid Firebase user ID.
 * @param {Array<Object>} items Normalized items from brightspaceApi.
 * @return {Promise<{created: number, changed: number, refreshed: number,
 *   unchanged: number, skippedRejected: number}>}
 */
async function saveImportedAssignments(uid, items) {
  const counts = {created: 0, changed: 0, refreshed: 0, unchanged: 0, skippedRejected: 0};
  const collectionRef = getAssignmentsCollection(uid);

  // De-duplicate by ID (last one wins) so one batch never writes a doc twice.
  const unique = [...new Map(items.map((i) => [i.id, i])).values()];

  for (const group of chunk(unique, CHUNK_SIZE)) {
    const refs = group.map((item) => collectionRef.doc(item.id));
    const snaps = await db.getAll(...refs);
    const batch = db.batch();
    let writes = 0;

    group.forEach((item, idx) => {
      const ref = refs[idx];
      const snap = snaps[idx];
      const incoming = {
        title: String(item.title || "Untitled").trim(),
        dueAt: toTimestamp(item.dueAt),
      };

      // Metadata refreshed on every sync, without review.
      const metadata = {
        courseId: item.courseId ? String(item.courseId) : null,
        courseName: item.courseName || null,
        sourceUrl: item.sourceUrl || null,
        brightspace: item.brightspace || null,
        lastSyncedAt: FieldValue.serverTimestamp(),
      };
      // Website imports: what the LLM read on the page, shown during review.
      if (item.extraction) metadata.extraction = item.extraction;

      if (!snap.exists) {
        batch.set(ref, {
          ...incoming,
          ...metadata,
          type: item.type || "assignment",
          source: item.source || "brightspace",
          status: "pending",
          confidence: typeof item.confidence === "number" ? item.confidence : null,
          userId: uid,
          reviewStatus: REVIEW_STATUS.PENDING,
          reviewReason: "new",
          pendingChanges: null,
          brightspaceSnapshot: incoming,
          reviewedAt: null,
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        });
        counts.created++;
        writes++;
        return;
      }

      const data = snap.data();
      const status = reviewStatusOf(data);
      const prevSnapshot = data.brightspaceSnapshot || {title: data.title, dueAt: data.dueAt || null};
      const changes = diffSnapshot(prevSnapshot, incoming);
      const hasChanges = Object.keys(changes).length > 0;

      if (status === REVIEW_STATUS.REJECTED) {
        // Respect the user's rejection; just remember what Brightspace says.
        batch.update(ref, {...metadata, brightspaceSnapshot: incoming});
        counts.skippedRejected++;
        writes++;
        return;
      }

      if (!hasChanges) {
        batch.update(ref, metadata);
        counts.unchanged++;
        writes++;
        return;
      }

      const update = {
        ...metadata,
        brightspaceSnapshot: incoming,
        updatedAt: FieldValue.serverTimestamp(),
      };

      if (status === REVIEW_STATUS.PENDING && data.reviewReason !== "changed") {
        // Still an unreviewed new item: show the latest values directly.
        Object.assign(update, changes);
        counts.refreshed++;
      } else {
        // Approved item (or one already awaiting a change review): keep the
        // approved values, queue the new ones for the user to accept.
        Object.assign(update, {
          reviewStatus: REVIEW_STATUS.PENDING,
          reviewReason: "changed",
          pendingChanges: {...(data.pendingChanges || {}), ...changes},
        });
        counts.changed++;
      }

      batch.update(ref, update);
      writes++;
    });

    if (writes > 0) await batch.commit();
  }

  return counts;
}

// ---------------------------------------------------------------------------
// Review queue
// ---------------------------------------------------------------------------

/**
 * Lists the user's assignments awaiting review, soonest due first.
 *
 * @param {string} uid Firebase user ID.
 * @param {string} [courseId] Only return items from this course.
 * @return {Promise<Array<Object>>} Serialized assignments.
 */
async function getPendingReview(uid, courseId) {
  const snapshot = await getAssignmentsCollection(uid)
      .where("reviewStatus", "==", REVIEW_STATUS.PENDING)
      .get();

  return snapshot.docs
      .map((doc) => serializeAssignment(doc.id, doc.data()))
      .filter((a) => !courseId || a.courseId === courseId)
      .sort((a, b) => {
        // ISO strings sort by date; "~" sorts after digits, so undated items
        // come last. (localeCompare would put "~" first.)
        const x = String(a.dueAt ?? "~");
        const y = String(b.dueAt ?? "~");
        return x < y ? -1 : x > y ? 1 : 0;
      });
}

/**
 * Validates and normalizes user edits supplied with an approval.
 *
 * @param {Object} edits Raw edits from the request.
 * @return {{updates?: Object, error?: string}}
 */
function normalizeEdits(edits) {
  if (edits === undefined || edits === null) return {updates: {}};
  if (typeof edits !== "object" || Array.isArray(edits)) return {error: "edits must be an object"};

  const updates = {};
  for (const [key, value] of Object.entries(edits)) {
    if (!EDITABLE_FIELDS.includes(key)) return {error: `Field cannot be edited: ${key}`};

    if (key === "title") {
      if (typeof value !== "string" || !value.trim()) return {error: "title must be a non-empty string"};
      updates.title = value.trim();
    } else if (key === "dueAt") {
      if (value === null) {
        updates.dueAt = null;
      } else {
        const ts = toTimestamp(value);
        if (!ts) return {error: "dueAt must be a valid date or null"};
        updates.dueAt = ts;
      }
    } else {
      updates[key] = value === null ? null : String(value).trim();
    }
  }
  return {updates};
}

/**
 * Approves one assignment awaiting review, optionally applying edits.
 * For a "changed" item, the pending Brightspace values are applied first,
 * then the user's edits on top.
 *
 * @param {string} uid Firebase user ID.
 * @param {string} assignmentId Assignment document ID.
 * @param {Object} [edits] Optional field edits (see EDITABLE_FIELDS).
 * @return {Promise<Object>} The approved assignment, serialized.
 * @throws {ReviewError}
 */
async function approveAssignment(uid, assignmentId, edits) {
  const {updates, error} = normalizeEdits(edits);
  if (error) throw new ReviewError(error, 400);

  const ref = getAssignmentsCollection(uid).doc(assignmentId);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new ReviewError("Assignment not found", 404);
    const data = snap.data();
    if (reviewStatusOf(data) !== REVIEW_STATUS.PENDING) {
      throw new ReviewError("Assignment is not awaiting review", 409);
    }

    const final = {
      ...(data.reviewReason === "changed" ? (data.pendingChanges || {}) : {}),
      ...updates,
      reviewStatus: REVIEW_STATUS.APPROVED,
      reviewReason: null,
      pendingChanges: null,
      reviewedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    };
    tx.update(ref, final);

    const now = admin.firestore.Timestamp.now();
    return serializeAssignment(assignmentId, {
      ...data, ...final, reviewedAt: now, updatedAt: now,
    });
  });
}

/**
 * Rejects one assignment awaiting review.
 *   - "new" items become "rejected" and are hidden (and not re-imported).
 *   - "changed" items go back to "approved" with the change discarded.
 *
 * @param {string} uid Firebase user ID.
 * @param {string} assignmentId Assignment document ID.
 * @return {Promise<{id: string, reviewStatus: string}>}
 * @throws {ReviewError}
 */
async function rejectAssignment(uid, assignmentId) {
  const ref = getAssignmentsCollection(uid).doc(assignmentId);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new ReviewError("Assignment not found", 404);
    const data = snap.data();
    if (reviewStatusOf(data) !== REVIEW_STATUS.PENDING) {
      throw new ReviewError("Assignment is not awaiting review", 409);
    }

    const reviewStatus = data.reviewReason === "changed" ?
      REVIEW_STATUS.APPROVED :
      REVIEW_STATUS.REJECTED;

    tx.update(ref, {
      reviewStatus,
      reviewReason: null,
      pendingChanges: null,
      reviewedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    return {id: assignmentId, reviewStatus};
  });
}

/**
 * Error with an HTTP status, thrown by the review functions.
 */
class ReviewError extends Error {
  constructor(message, status) {
    super(message);
    this.name = "ReviewError";
    this.status = status;
  }
}

module.exports = {
  REVIEW_STATUS,
  ReviewError,
  reviewStatusOf,
  isFinalized,
  serializeAssignment,
  saveImportedAssignments,
  getPendingReview,
  approveAssignment,
  rejectAssignment,
  // exported for tests
  diffSnapshot,
  normalizeEdits,
};
