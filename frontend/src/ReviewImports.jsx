import { formatDateTime, groupByCategory, hostOf } from "./assignments";

// AI suggestions below this confidence get a "Check this" label.
const LOW_CONFIDENCE = 0.6;

/**
 * Where a website or PDF import came from and what the AI read, for
 * review. Uploaded PDFs have no address to link to.
 */
function WebsiteDetails({ item }) {
  const extraction = item.extraction || {};
  const lowConfidence =
    typeof item.confidence === "number" && item.confidence < LOW_CONFIDENCE;
  return (
    <>
      <p>
        From{" "}
        {item.sourceUrl ? (
          <a href={item.sourceUrl} target="_blank" rel="noopener noreferrer">
            {extraction.pageTitle || hostOf(item.sourceUrl)}
          </a>
        ) : (
          <strong>{extraction.fileName || extraction.pageTitle || "a PDF"}</strong>
        )}
        {" · suggested by AI"}
        {lowConfidence && <span className="changed-label">Check this</span>}
      </p>
      {extraction.evidence && (
        <p className="evidence">“{extraction.evidence}”</p>
      )}
      {item.dueAt && extraction.dueFromWeek && (
        <p>
          Date worked out from Week {extraction.dueFromWeek} and your term
          start date.
        </p>
      )}
      {item.dueAt && extraction.dueTimeStated === false && (
        <p>No time on the page, so 11:59 PM is assumed.</p>
      )}
    </>
  );
}

function emptyMessage(course) {
  if (!course) return "All caught up! No assignments awaiting review.";
  if (course.found === 0) {
    return "No items with due dates were found in this course.";
  }
  return "All caught up! You've reviewed everything found in this course.";
}

function ReviewItem({ item, showCourse, disabled, onReview }) {
  const isChange = item.reviewReason === "changed";
  const changes = item.pendingChanges || {};

  return (
    <div className="review-card">
      <div>
        <h3>
          {item.title}
          {isChange && <span className="changed-label">Updated</span>}
        </h3>
        {showCourse && (item.courseName || item.courseId) && (
          <p>{item.courseName || item.courseId}</p>
        )}
        {(item.source === "website" || item.source === "pdf") && (
          <WebsiteDetails item={item} />
        )}

        {isChange ? (
          <>
            {"title" in changes && (
              <p className="change">
                Title: <s>{item.title}</s> → <strong>{changes.title}</strong>
              </p>
            )}
            {"dueAt" in changes && (
              <p className="change">
                Due: <s>{formatDateTime(item.dueAt)}</s> →{" "}
                <strong>{formatDateTime(changes.dueAt)}</strong>
              </p>
            )}
          </>
        ) : (
          <span>Due {formatDateTime(item.dueAt)}</span>
        )}
      </div>

      <div className="review-actions">
        <button
          className="approve-button"
          disabled={disabled}
          onClick={() => onReview("approve", [item])}
          aria-label={`${isChange ? "Accept change to" : "Approve"} ${item.title}`}
        >
          {isChange ? "Accept change" : "Approve"}
        </button>
        <button
          className="reject-button"
          disabled={disabled}
          onClick={() => onReview("reject", [item])}
          aria-label={`${isChange ? "Ignore change to" : "Reject"} ${item.title}`}
        >
          {isChange ? "Ignore change" : "Reject"}
        </button>
      </div>
    </div>
  );
}

/**
 * Review queue, grouped by category.
 *
 * course: the course to show ({id, name, found}), or null for all courses.
 * onReview(action, items): action is "approve" or "reject".
 */
function ReviewImports({ items, course, loading, disabled, onReview, onShowAll }) {
  const visibleItems = course
    ? items.filter((item) => item.courseId === course.id)
    : items;

  function rejectGroup(group) {
    const confirmed = window.confirm(
      `Reject all ${group.items.length} under ${group.label}? New items ` +
        "won't be imported again. Updated items keep their current details."
    );
    if (confirmed) onReview("reject", group.items);
  }

  return (
    <section className="content-card">
      <div className="section-heading">
        <h2>{course ? course.name : "Pending Assignments"}</h2>
        <span className="pending-label">{visibleItems.length} pending</span>
      </div>

      <p className="section-description">
        Showing items with due dates. Approve a whole category or one item at
        a time. Only approved items are added to your dashboard.
      </p>

      {course && (
        <button className="text-button" onClick={onShowAll}>
          Show all courses
        </button>
      )}

      {visibleItems.length === 0 && (
        <p className="empty-state">
          {loading ? "Loading…" : emptyMessage(course)}
        </p>
      )}

      {groupByCategory(visibleItems).map((group) => (
        <section className="review-group" key={group.type}>
          <div className="review-group-heading">
            <h3>{group.label} ({group.items.length})</h3>
            <div className="review-actions">
              <button
                className="approve-button"
                disabled={disabled}
                onClick={() => onReview("approve", group.items)}
                aria-label={`Approve all ${group.label}`}
              >
                Approve all
              </button>
              <button
                className="reject-button"
                disabled={disabled}
                onClick={() => rejectGroup(group)}
                aria-label={`Reject all ${group.label}`}
              >
                Reject all
              </button>
            </div>
          </div>

          {group.items.map((item) => (
            <ReviewItem
              key={item.id}
              item={item}
              showCourse={!course}
              disabled={disabled}
              onReview={onReview}
            />
          ))}
        </section>
      ))}
    </section>
  );
}

export default ReviewImports;
