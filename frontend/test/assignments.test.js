// Unit tests: src/assignments.js (dashboard and review-screen helpers).
// Run with `npm test` (node:test; no browser needed).

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  hostOf,
  groupByCategory,
  toDateKey,
  toTask,
  formatDateTime,
} from "../src/assignments.js";

describe("hostOf", () => {
  test("returns the host name of a URL", () => {
    assert.equal(hostOf("https://cs.lmu.edu/~ray/classes/dsa/"), "cs.lmu.edu");
  });
  test("returns the input unchanged when it is not a URL", () => {
    assert.equal(hostOf("not a url"), "not a url");
    assert.equal(hostOf(""), "");
  });
});

describe("groupByCategory", () => {
  const items = [
    { id: 1, type: "quiz" },
    { id: 2, type: "assignment" },
    { id: 3, type: "mystery" },
    { id: 4, type: "assignment" },
    { id: 5, type: "other" },
  ];

  test("groups in display order, with unknown types under Other", () => {
    const groups = groupByCategory(items);
    assert.deepEqual(
      groups.map((g) => [g.label, g.items.map((i) => i.id)]),
      [
        ["Assignments", [2, 4]],
        ["Quizzes", [1]],
        ["Other", [3, 5]],
      ]
    );
  });

  test("leaves out empty groups", () => {
    assert.deepEqual(groupByCategory([]), []);
  });
});

describe("toDateKey", () => {
  test("formats a local date as YYYY-MM-DD with zero padding", () => {
    assert.equal(toDateKey(new Date(2026, 0, 5)), "2026-01-05");
    assert.equal(toDateKey(new Date(2026, 11, 31, 23, 59)), "2026-12-31");
  });
});

describe("toTask", () => {
  test("maps an API assignment to a dashboard task", () => {
    const due = new Date(2026, 11, 5, 10, 0);
    assert.deepEqual(
      toTask({
        id: "a1",
        title: "Lab 1",
        courseName: "CMSI 4071",
        courseId: "101",
        dueAt: due.toISOString(),
        source: "brightspace",
        status: "pending",
      }),
      {
        id: "a1",
        title: "Lab 1",
        course: "CMSI 4071",
        dueDate: "2026-12-05",
        source: "Brightspace",
        completed: false,
      }
    );
  });

  test("falls back to course id, then Personal; no date gives an empty key", () => {
    const base = { id: "x", title: "T", source: "manual", status: "completed" };
    assert.equal(toTask({ ...base, courseId: "101" }).course, "101");
    const task = toTask(base);
    assert.equal(task.course, "Personal");
    assert.equal(task.dueDate, "");
    assert.equal(task.source, "Manually Added");
    assert.equal(task.completed, true);
  });

  test("unknown sources are shown as they are", () => {
    assert.equal(toTask({ source: "pdf" }).source, "pdf");
    assert.equal(toTask({ source: "website" }).source, "Course Website");
  });
});

describe("formatDateTime", () => {
  test("formats an ISO date in US English", () => {
    const text = formatDateTime(new Date(2026, 11, 5, 10, 0).toISOString());
    assert.match(text, /^Dec 5, 2026, 10:00\sAM$/);
  });
  test("a missing date reads 'No due date'", () => {
    assert.equal(formatDateTime(null), "No due date");
    assert.equal(formatDateTime(""), "No due date");
  });
});
