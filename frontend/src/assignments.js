// Review groups, in display order. Types come from the backend's
// ENTITY_TYPE_MAP (Brightspace) and ASSIGNMENT_TYPES (website imports);
// anything else goes under "Other".
const CATEGORIES = [
  { type: "assignment", label: "Assignments" },
  { type: "quiz", label: "Quizzes" },
  { type: "exam", label: "Exams" },
  { type: "project", label: "Projects" },
  { type: "reading", label: "Readings" },
  { type: "discussion", label: "Discussion Posts" },
  { type: "survey", label: "Surveys" },
];

const SOURCE_LABELS = {
  brightspace: "Brightspace",
  manual: "Manually Added",
  website: "Course Website",
};

/** Hostname of a URL, for showing where an import came from. */
export function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

/** Groups assignments by category, leaving out empty groups. */
export function groupByCategory(items) {
  const known = new Set(CATEGORIES.map((category) => category.type));
  return [
    ...CATEGORIES.map((category) => ({
      ...category,
      items: items.filter((item) => item.type === category.type),
    })),
    {
      type: "other",
      label: "Other",
      items: items.filter((item) => !known.has(item.type)),
    },
  ].filter((group) => group.items.length > 0);
}

/** Local calendar day (YYYY-MM-DD) for a Date. */
export function toDateKey(date) {
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
}

/** Converts an assignment from the API to the dashboard's task shape. */
export function toTask(assignment) {
  return {
    id: assignment.id,
    title: assignment.title,
    course: assignment.courseName || assignment.courseId || "Personal",
    // "" (no due date) matches no calendar day.
    dueDate: assignment.dueAt ? toDateKey(new Date(assignment.dueAt)) : "",
    source: SOURCE_LABELS[assignment.source] || assignment.source,
    completed: assignment.status === "completed",
  };
}

/** Formats an ISO date as e.g. "Dec 4, 2026, 11:59 PM". */
export function formatDateTime(iso) {
  if (!iso) return "No due date";
  return new Date(iso).toLocaleString("en-US", {
    dateStyle: "medium",
    timeStyle: "short",
  });
}
