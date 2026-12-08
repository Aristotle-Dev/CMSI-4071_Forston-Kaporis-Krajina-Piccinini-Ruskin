import { useEffect, useState } from "react";
import {
  onAuthStateChanged,
  sendPasswordResetEmail,
  signOut,
  updateProfile,
} from "firebase/auth";
import { api } from "./api";
import { toDateKey, toTask } from "./assignments";
import BrightspaceSource from "./BrightspaceSource";
import { auth } from "./firebase";
import ReviewImports from "./ReviewImports";
import SignIn from "./SignIn";
import WebsiteSource from "./WebsiteSource";
import "./App.css";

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

  function handleWebsiteImported(result) {
    const { url, file } = result.source;
    const page =
      result.source.courseName || result.source.title || file?.name || "that page";
    // Replace what was waiting from this page or file with the new list.
    const sameSource = (item) =>
      file
        ? item.extraction?.fileSha256 === file.sha256
        : url && item.sourceUrl === url;
    setImports((current) => [
      ...current.filter((item) => !sameSource(item)),
      ...result.assignments,
    ]);
    setReviewCourse(null);

    if (result.found === 0) {
      setNotice({ type: "error", text: `No assignments were found on ${page}.` });
      return;
    }
    const waiting = result.assignments.length;
    const extraPages = result.source.pagesRead?.length || 0;
    setNotice({
      type: "success",
      text: [
        `Found ${result.found} items on ${page}.`,
        extraPages > 0 &&
          `Also read ${extraPages} linked page${extraPages > 1 ? "s" : ""} for dates.`,
        waiting > 0
          ? `${waiting} are waiting for your review.`
          : "You've already reviewed all of them.",
        ...result.warnings,
      ]
        .filter(Boolean)
        .join(" "),
    });
    setActivePage((current) =>
      current === "Sources" && waiting > 0 ? "Review Imports" : current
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
    "Settings",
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
              {activePage === "Settings"
                ? "Manage your Gather account."
                : "Your assignments, deadlines, and tasks in one place."}
            </p>
          </div>

          {activePage !== "Settings" && (
            <button className="add-button" onClick={addTask}>
              + Add Task
            </button>
          )}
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

        {activePage === "Settings" && <Settings user={user} />}

        {activePage === "Sources" && (
          <section className="content-card">
            <h2>External Sources</h2>
            <p className="section-description">
              Connect Brightspace or paste a course web page to import your
              assignments. You review everything before it's added.
            </p>

            <BrightspaceSource
              onCourseSynced={handleCourseSynced}
              onDisconnected={handleDisconnected}
            />

            <WebsiteSource onImported={handleWebsiteImported} />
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

function Settings({ user }) {
  const [displayName, setDisplayName] = useState(user.displayName ?? "");
  const [openSection, setOpenSection] = useState(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState(null);

  async function runAction(action, successMessage, errorMessage) {
    setBusy(true);
    setNotice(null);

    try {
      await action();
      if (successMessage) {
        setNotice({ type: "success", text: successMessage });
      }
    } catch {
      setNotice({ type: "error", text: errorMessage });
    } finally {
      setBusy(false);
    }
  }

  function saveProfile(event) {
    event.preventDefault();
    const name = displayName.trim();

    return runAction(
      async () => {
        await updateProfile(user, { displayName: name || null });
        setDisplayName(name);
      },
      "Your profile was saved.",
      "We couldn't save your profile. Please try again."
    );
  }

  function sendResetLink() {
    return runAction(
      () => sendPasswordResetEmail(auth, user.email),
      "Check your inbox and spam folder for a password reset link.",
      "We couldn't send a reset link. Please try again."
    );
  }

  return (
    <section className="gather-settings" aria-label="Account settings">
      <style>{`
        .gather-settings { display: grid; gap: 14px; max-width: 720px; }
        .gather-settings-item {
          min-width: 0;
          background: #fff;
          border: 1px solid #e5e4ef;
          border-radius: 16px;
          box-shadow: 0 3px 12px #27204308;
        }
        .gather-settings-item.is-open { border-color: #c9c1f1; }
        .gather-settings-trigger {
          display: grid;
          grid-template-columns: 44px minmax(0, 1fr) auto;
          align-items: center;
          gap: 14px;
          width: 100%;
          padding: 16px 18px;
          border: 0;
          border-radius: 15px;
          background: transparent;
          color: #242c43;
          text-align: left;
          cursor: pointer;
        }
        .gather-settings-trigger:hover,
        .gather-settings-trigger[aria-expanded="true"] { background: #f6f3ff; }
        .gather-settings-trigger:focus-visible,
        .gather-settings input:focus-visible,
        .gather-settings-action:focus-visible {
          outline: 2px solid #6654cc;
          outline-offset: 3px;
        }
        .gather-settings-icon {
          display: grid;
          place-items: center;
          width: 44px;
          height: 44px;
          border-radius: 12px;
          background: #eee9ff;
          color: #5946bb;
          font-size: 19px;
        }
        .gather-settings-title { display: block; font-weight: 700; }
        .gather-settings-description {
          display: block;
          margin-top: 4px;
          color: #58627a;
          font-size: 14px;
        }
        .gather-settings-chevron {
          color: #5946bb;
          transition: transform 150ms ease;
        }
        .gather-settings-trigger[aria-expanded="true"] .gather-settings-chevron {
          transform: rotate(180deg);
        }
        .gather-settings-panel {
          padding: 18px;
          border-top: 1px solid #eeedf5;
          overflow-wrap: anywhere;
        }
        .gather-settings-panel p { margin: 0 0 14px; }
        .gather-settings-form { display: grid; gap: 10px; justify-items: start; }
        .gather-settings-form input {
          width: min(100%, 360px);
          min-height: 44px;
          padding: 10px 12px;
          border: 1px solid #d5d3e4;
          border-radius: 10px;
        }
        .gather-settings-action { min-height: 44px; }
        .gather-settings-sign-out {
          padding: 8px 16px;
          border: 1px solid #ecc8cf;
          border-radius: 10px;
          background: #fff5f6;
          color: #9b263a;
          cursor: pointer;
        }
        .gather-settings-action:disabled { opacity: .65; cursor: wait; }
        @media (prefers-reduced-motion: reduce) {
          .gather-settings-chevron { transition: none; }
        }
      `}</style>

      <SettingsOption
        id="profile"
        icon="●"
        title="Account details"
        description="View your email and edit your display name"
        openSection={openSection}
        setOpenSection={setOpenSection}
      >
        <p>Signed in as <strong>{user.email}</strong></p>
        <form className="gather-settings-form" onSubmit={saveProfile}>
          <label htmlFor="settings-display-name">Display name</label>
          <input
            id="settings-display-name"
            type="text"
            autoComplete="nickname"
            value={displayName}
            onChange={(event) => setDisplayName(event.target.value)}
            disabled={busy}
          />
          <button className="add-button gather-settings-action" type="submit" disabled={busy}>
            Save profile
          </button>
        </form>
      </SettingsOption>

      <SettingsOption
        id="password"
        icon="✦"
        title="Password"
        description="Request a password reset link"
        openSection={openSection}
        setOpenSection={setOpenSection}
      >
        <p>Gather will send a reset link to your sign-in email.</p>
        <button
          className="add-button gather-settings-action"
          type="button"
          onClick={sendResetLink}
          disabled={busy || !user.email}
        >
          Send reset link
        </button>
      </SettingsOption>

      <SettingsOption
        id="session"
        icon="↪"
        title="Sign out"
        description="End your current Gather session"
        openSection={openSection}
        setOpenSection={setOpenSection}
      >
        <p>Sign out of Gather on this device?</p>
        <button
          className="gather-settings-action gather-settings-sign-out"
          type="button"
          disabled={busy}
          onClick={() =>
            runAction(
              () => signOut(auth),
              null,
              "We couldn't sign you out. Please try again."
            )
          }
        >
          Sign out
        </button>
      </SettingsOption>

      {notice && (
        <p
          className={`notice ${notice.type}`}
          role={notice.type === "error" ? "alert" : "status"}
        >
          {notice.text}
        </p>
      )}
    </section>
  );
}

function SettingsOption({
  id, icon, title, description, openSection, setOpenSection, children,
}) {
  const expanded = openSection === id;
  const panelId = `settings-panel-${id}`;

  return (
    <div className={`gather-settings-item ${expanded ? "is-open" : ""}`}>
      <button
        className="gather-settings-trigger"
        type="button"
        aria-expanded={expanded}
        aria-controls={panelId}
        onClick={() => setOpenSection(expanded ? null : id)}
      >
        <span className="gather-settings-icon" aria-hidden="true">{icon}</span>
        <span>
          <span className="gather-settings-title">{title}</span>
          <span className="gather-settings-description">{description}</span>
        </span>
        <span className="gather-settings-chevron" aria-hidden="true">⌄</span>
      </button>
      <div id={panelId} className="gather-settings-panel" hidden={!expanded}>
        {children}
      </div>
    </div>
  );
}

export default App;