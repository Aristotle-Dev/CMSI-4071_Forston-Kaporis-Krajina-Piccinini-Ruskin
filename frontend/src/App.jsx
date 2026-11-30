
import { useEffect, useState } from "react";
import { onAuthStateChanged, signOut } from "firebase/auth";
import { api } from "./api";
import { toDateKey, toTask } from "./assignments";
import BrightspaceSource from "./BrightspaceSource";
import { auth } from "./firebase";
import ReviewImports from "./ReviewImports";
import SignIn from "./SignIn";
import "./App.css";

// Placeholders for sources that aren't built yet.
const otherSources = ["Professor Websites", "University Websites"];

// The backend accepts at most this many IDs per approve/reject request.
const MAX_REVIEW_BATCH = 100;

/**
 * Reads the result when Brightspace sends the user back to
 * /brightspace/success or /brightspace/error. Null on a normal page load.
 */
function readConnectResult() {
  const { pathname, search } = window.location;
  if (pathname === "/brightspace/success") {
    return {
      type: "success",
      text: "Brightspace connected! Pick a course to find its assignments.",
    };
  }
  if (pathname === "/brightspace/error") {
    const denied =
      new URLSearchParams(search).get("reason") === "access_denied";
    return {
      type: "error",
      text: denied
        ? "Brightspace wasn't connected because access wasn't approved."
        : "Couldn't connect Brightspace. Please try again.",
    };
  }
  return null;
}

async function loadAssignments() {
  const [approved, review] = await Promise.all([
    api("POST", "/assignments/read"),
    api("POST", "/assignments/review"),
  ]);
  return {
    tasks: approved.assignments.map(toTask),
    pending: review.assignments,
  };
}

function formatDate(date) {
  if (!date) return "No due date";
  return new Date(`${date}T12:00:00`).toLocaleDateString(
    "en-US",
    { month: "short", day: "numeric" }
  );
}

function App() {
  // undefined until Firebase has checked for a saved session
  const [user, setUser] = useState(undefined);

  useEffect(() => onAuthStateChanged(auth, setUser), []);

  if (user === undefined) {
    return <main className="signin-page">Loading…</main>;
  }
  if (!user) return <SignIn />;
  // The key clears all workspace state when a different user signs in.
  return <Workspace key={user.uid} user={user} />;
}

function Workspace({ user }) {
  const [tasks, setTasks] = useState([]);
  const [imports, setImports] = useState([]);
  const [loading, setLoading] = useState(true);
  const [reviewing, setReviewing] = useState(false);
  const [reviewCourse, setReviewCourse] = useState(null);
  // {type: "success" | "error", text} shown at the top of the page
  const [notice, setNotice] = useState(readConnectResult);
  const [activePage, setActivePage] = useState(
    notice ? "Sources" : "Dashboard"
  );
  const [calendarOpen, setCalendarOpen] = useState(false);
  const [selectedDate, setSelectedDate] = useState(null);
  const [calendarMonth, setCalendarMonth] = useState(
    new Date(new Date().getFullYear(), new Date().getMonth(), 1)
  );

  useEffect(() => {
    // Clear /brightspace/... so a refresh doesn't show the message again.
    if (window.location.pathname.startsWith("/brightspace/")) {
      window.history.replaceState(null, "", "/");
    }
  }, []);

  useEffect(() => {
    let ignore = false;
    loadAssignments()
      .then((result) => {
        if (ignore) return;
        setTasks(result.tasks);
        setImports(result.pending);
      })
      .catch((err) => {
        if (!ignore) showError(err.message);
      })
      .finally(() => {
        if (!ignore) setLoading(false);
      });
    return () => {
      ignore = true;
    };
  }, []);

  const todayKey = toDateKey(new Date());

  const completedCount = tasks.filter((task) => task.completed).length;
  const sortedTasks = [...tasks].sort((a, b) =>
    a.dueDate.localeCompare(b.dueDate)
  );

  const visibleTasks = sortedTasks.filter((task) => {
    if (selectedDate && task.dueDate !== selectedDate) return false;
    if (activePage === "My Tasks") return !task.completed;
    return true;
  });

  function showError(text) {
    setNotice({ type: "error", text });
  }

  async function refresh() {
    try {
      const result = await loadAssignments();
      setTasks(result.tasks);
      setImports(result.pending);
    } catch (err) {
      showError(err.message);
    }
  }

  async function toggleTask(id) {
    const completed = !tasks.find((task) => task.id === id).completed;
    const setCompleted = (value) =>
      setTasks((current) =>
        current.map((task) =>
          task.id === id ? { ...task, completed: value } : task
        )
      );

    setCompleted(completed); // update right away; undo if saving fails
    try {
      await api("POST", "/assignments/patch", {
        id,
        status: completed ? "completed" : "pending",
      });
    } catch (err) {
      setCompleted(!completed);
      showError(err.message);
    }
  }

  async function addTask() {
    const title = window.prompt("Assignment title:");
    if (!title?.trim()) return;

    const course = window.prompt("Course or category:", "Personal");
    if (course === null) return;

    const dueDate = window.prompt("Due date (YYYY-MM-DD):");
    if (!dueDate) return;

    const parsed = new Date(`${dueDate}T12:00:00`);
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(dueDate) ||
      Number.isNaN(parsed.getTime()) ||
      toDateKey(parsed) !== dueDate
    ) {
      window.alert("Please enter a valid date (YYYY-MM-DD).");
      return;
    }

    try {
      await api("POST", "/assignments/create", {
        title: title.trim(),
        courseId: course.trim() || "Personal",
        dueAt: new Date(`${dueDate}T23:59:00`).toISOString(),
        source: "manual",
      });
    } catch (err) {
      showError(err.message);
      return;
    }
    await refresh();
  }

  async function reviewItems(action, items) {
    setReviewing(true);
    setNotice(null);

    let problem = "";
    try {
      const ids = items.map((item) => item.id);
      let failedCount = 0;
      for (let i = 0; i < ids.length; i += MAX_REVIEW_BATCH) {
        const result = await api("POST", `/assignments/review/${action}`, {
          ids: ids.slice(i, i + MAX_REVIEW_BATCH),
        });
        failedCount += result.failed.length;
      }
      if (failedCount > 0) {
        problem = `${failedCount} of ${ids.length} items couldn't be updated. Please try again.`;
      }
    } catch (err) {
      problem = err.message;
    }

    // Reload even after an error, since some items may have been saved.
    await refresh();
    if (problem) showError(problem);
    setReviewing(false);
  }

  function handleCourseSynced(course, result) {
    const id = String(course.orgUnitId);
    setImports((current) => [
      ...current.filter((item) => item.courseId !== id),
      ...result.assignments,
    ]);
    setReviewCourse({ id, name: course.name, found: result.found });
    setNotice(null);
    // Don't pull the user away if they've moved to another page.
    setActivePage((current) =>
      current === "Sources" ? "Review Imports" : current
    );
  }

  function handleDisconnected() {
    setReviewCourse(null);
    setNotice(null);
    refresh();
  }

  function openReviewQueue() {
    setReviewCourse(null);
    setActivePage("Review Imports");
  }

  function changeMonth(amount) {
    setCalendarMonth(
      new Date(
        calendarMonth.getFullYear(),
        calendarMonth.getMonth() + amount,
        1
      )
    );
    setSelectedDate(null);
  }

  const year = calendarMonth.getFullYear();
  const month = calendarMonth.getMonth();
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const firstWeekday = new Date(year, month, 1).getDay();

  const calendarDays = [
    ...Array(firstWeekday).fill(null),
    ...Array.from({ length: daysInMonth }, (_, i) => i + 1),
  ];

  function dateKey(day) {
    return `${year}-${String(month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  }

  const menuItems = [
    "Dashboard",
    "My Tasks",
    "Review Imports",
    "Sources",
  ];

  return (
    <div className="app-layout">
      {/* LEFT NAVIGATION */}
      <aside className="sidebar">
        <h1 className="logo">Gather<span>.</span></h1>

        <p className="sidebar-label">WORKSPACE</p>

        <nav className="navigation">
          {menuItems.map((item) => (
            <button
              key={item}
              className={
                activePage === item
                  ? "nav-item active"
                  : "nav-item"
              }
              onClick={() => {
                setActivePage(item);
                setReviewCourse(null);
                setSelectedDate(null);
                setNotice(null);
              }}
            >
              <span>{item}</span>
              {item === "Review Imports" && imports.length > 0 && (
                <span className="nav-count">{imports.length}</span>
              )}
            </button>
          ))}
        </nav>

        <div className="sidebar-bottom">
          <p className="user-email">{user.email}</p>
          <button className="text-button" onClick={() => signOut(auth)}>
            Sign out
          </button>
        </div>
      </aside>

      {/* MAIN CONTENT */}
      <main className="main-content">
        <header className="page-header">
          <div>
            <p className="eyebrow">YOUR WORKSPACE</p>
            <h1>{activePage}</h1>
            <p className="subtitle">
              Your assignments, deadlines, and tasks in one place.
            </p>
          </div>

          <button className="add-button" onClick={addTask}>
            + Add Task
          </button>
        </header>

        {notice && (
          <p
            className={`notice ${notice.type}`}
            role={notice.type === "error" ? "alert" : "status"}
          >
            {notice.text}
          </p>
        )}

        {(activePage === "Dashboard" ||
          activePage === "My Tasks") && (
          <>
            <section className="stats-grid">
              <div className="stat-card">
                <span>Total Tasks</span>
                <strong>{tasks.length}</strong>
              </div>

              <div className="stat-card">
                <span>To Do</span>
                <strong>{tasks.length - completedCount}</strong>
              </div>

              <div className="stat-card">
                <span>Completed</span>
                <strong>{completedCount}</strong>
              </div>
            </section>

            {imports.length > 0 && (
              <div className="import-banner">
                <div>
                  <strong>
                    {imports.length} assignments awaiting review
                  </strong>
                  <p>
                    Review suggested tasks before adding them
                    to your dashboard.
                  </p>
                </div>
                <button onClick={openReviewQueue}>
                  Review now
                </button>
              </div>
            )}

            <section className="content-card">
              <div className="section-heading">
                <h2>
                  {selectedDate
                    ? `Assignments for ${formatDate(selectedDate)}`
                    : "My Assignments"}
                </h2>

                {selectedDate && (
                  <button
                    className="text-button"
                    onClick={() => setSelectedDate(null)}
                  >
                    Show all
                  </button>
                )}
              </div>

              {visibleTasks.length === 0 ? (
                <p className="empty-state">
                  {loading ? "Loading…" : "No assignments to display."}
                </p>
              ) : (
                visibleTasks.map((task) => (
                  <div className="assignment-card" key={task.id}>
                    <input
                      type="checkbox"
                      checked={task.completed}
                      onChange={() => toggleTask(task.id)}
                      aria-label={`Complete ${task.title}`}
                    />

                    <div className="assignment-details">
                      <h3 className={task.completed ? "done" : ""}>
                        {task.title}
                      </h3>
                      <p>
                        {task.course} · {task.source}
                      </p>
                    </div>

                    <span className="assignment-date">
                      {formatDate(task.dueDate)}
                    </span>
                  </div>
                ))
              )}
            </section>
          </>
        )}

        {activePage === "Review Imports" && (
          <ReviewImports
            items={imports}
            course={reviewCourse}
            loading={loading}
            disabled={reviewing}
            onReview={reviewItems}
            onShowAll={() => setReviewCourse(null)}
          />
        )}

        {activePage === "Sources" && (
          <section className="content-card">
            <h2>External Sources</h2>
            <p className="section-description">
              Connect Brightspace to import your assignments. The other
              sources are placeholders and can't be connected yet.
            </p>

            <BrightspaceSource
              onCourseSynced={handleCourseSynced}
              onDisconnected={handleDisconnected}
            />

            {otherSources.map((name) => (
              <div className="source-card" key={name}>
                <div>
                  <h3>{name}</h3>
                  <p>Assignment and deadline information</p>
                </div>
                <span className="source-status">Not available yet</span>
              </div>
            ))}
          </section>
        )}
      </main>

      {/* CALENDAR TOGGLE */}
      <button
        className={`calendar-toggle ${calendarOpen ? "open" : ""}`}
        onClick={() => setCalendarOpen((open) => !open)}
        aria-label={calendarOpen ? "Close calendar" : "Open calendar"}
        aria-expanded={calendarOpen}
        aria-controls="gather-calendar"
      >
        <span>{calendarOpen ? "→" : "📅"}</span>
        {!calendarOpen && <span>Calendar</span>}
      </button>

      {/* SLIDING RIGHT CALENDAR */}
      <aside
        id="gather-calendar"
        className={`calendar-sidebar ${calendarOpen ? "open" : ""}`}
        aria-hidden={!calendarOpen}
        inert={!calendarOpen}
      >
        <div className="calendar-heading">
          <h2>Calendar</h2>
          <p>Stay on top of your deadlines.</p>
        </div>

        <div className="calendar-box">
          <div className="month-header">
            <h3>
              {calendarMonth.toLocaleDateString("en-US", {
                month: "long",
                year: "numeric",
              })}
            </h3>

            <div className="month-buttons">
              <button
                onClick={() => changeMonth(-1)}
                aria-label="Previous month"
              >
                ‹
              </button>
              <button
                onClick={() => changeMonth(1)}
                aria-label="Next month"
              >
                ›
              </button>
            </div>
          </div>

          <div className="calendar-grid">
            {["S", "M", "T", "W", "T", "F", "S"].map(
              (day, index) => (
                <span className="weekday" key={index}>
                  {day}
                </span>
              )
            )}

            {calendarDays.map((day, index) => {
              if (!day) {
                return <span key={`empty-${index}`} />;
              }

              const date = dateKey(day);
              const hasTask = tasks.some(
                (task) => task.dueDate === date
              );

              return (
                <button
                  key={date}
                  className={[
                    "calendar-day",
                    date === todayKey ? "today" : "",
                    date === selectedDate ? "selected" : "",
                  ].join(" ")}
                  onClick={() => {
                    setSelectedDate(
                      selectedDate === date ? null : date
                    );
                    setActivePage("Dashboard");
                  }}
                >
                  {day}
                  {hasTask && <span className="task-dot" />}
                </button>
              );
            })}
          </div>
        </div>

        <section className="upcoming-section">
          <h3>Upcoming Deadlines</h3>

          {sortedTasks.filter(
            (task) =>
              !task.completed && task.dueDate >= todayKey
          ).length === 0 ? (
            <p className="empty-state">
              No upcoming deadlines.
            </p>
          ) : (
            sortedTasks
              .filter(
                (task) =>
                  !task.completed && task.dueDate >= todayKey
              )
              .slice(0, 5)
              .map((task) => (
                <div className="upcoming-task" key={task.id}>
                  <span className="upcoming-dot" />
                  <div>
                    <strong>{task.title}</strong>
                    <p>{formatDate(task.dueDate)}</p>
                  </div>
                </div>
              ))
          )}
        </section>
      </aside>
    </div>
  );
}

export default App;
