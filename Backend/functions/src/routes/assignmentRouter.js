const express = require("express");
const {authenticate} = require("../middleware/auth");
const {
  deleteAssignmentHandler,
  patchAssignmentHandler,
  createAssignmentHandler,
  readAssignmentHandler,
  listReviewHandler,
  approveReviewHandler,
  rejectReviewHandler,
} = require("../handlers/assignments");

const router = express.Router();

router.post("/delete", authenticate, deleteAssignmentHandler);
router.post("/patch", authenticate, patchAssignmentHandler);
router.post("/create", authenticate, createAssignmentHandler);
router.post("/read", authenticate, readAssignmentHandler);

// Review queue for imported (Brightspace) assignments
router.post("/review", authenticate, listReviewHandler);
router.post("/review/approve", authenticate, approveReviewHandler);
router.post("/review/reject", authenticate, rejectReviewHandler);

module.exports = router;
