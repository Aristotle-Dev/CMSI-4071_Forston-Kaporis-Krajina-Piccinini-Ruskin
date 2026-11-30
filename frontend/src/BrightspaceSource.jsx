import { useEffect, useState } from "react";
import { api } from "./api";

async function loadConnection() {
  const { connected } = await api("GET", "/brightspace/status");
  if (!connected) return { status: "disconnected", courses: [] };

  try {
    const { courses } = await api("GET", "/brightspace/courses");
    return { status: "connected", courses };
  } catch (err) {
    if (err.reconnect) return { status: "expired", courses: [] };
    throw err;
  }
}

function isCurrent(course) {
  return (
    course.isActive &&
    course.canAccess &&
    (!course.endDate || new Date(course.endDate) > new Date())
  );
}

const STATUS_LABELS = {
  loading: "Checking…",
  disconnected: "Not connected",
  connected: "Connected",
  expired: "Reconnect needed",
  error: "Unavailable",
};

/**
 * Brightspace connection and course list.
 *
 * onCourseSynced(course, result) runs after a course's items are saved for
 * review; onDisconnected() runs after its data has been deleted.
 */
function BrightspaceSource({ onCourseSynced, onDisconnected }) {
  const [connection, setConnection] = useState({
    status: "loading",
    courses: [],
  });
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [error, setError] = useState("");
  const [showPast, setShowPast] = useState(false);
  const [syncingId, setSyncingId] = useState(null);
  const [busy, setBusy] = useState(false); // connecting or disconnecting

  useEffect(() => {
    let ignore = false;
    loadConnection()
      .then((result) => {
        if (!ignore) setConnection(result);
      })
      .catch((err) => {
        if (ignore) return;
        setConnection({ status: "error", courses: [] });
        setError(err.message);
      });
    return () => {
      ignore = true;
    };
  }, [loadAttempt]);

  const { status, courses } = connection;
  const working = busy || syncingId !== null;
  const currentCourses = courses.filter(isCurrent);
  const pastCourses = courses.filter((course) => !isCurrent(course));
  const visibleCourses = showPast
    ? [...currentCourses, ...pastCourses]
    : currentCourses;

  function retry() {
    setError("");
    setConnection({ status: "loading", courses: [] });
    setLoadAttempt((attempt) => attempt + 1);
  }

  async function connect() {
    setBusy(true);
    setError("");
    try {
      const { authorizeUrl } = await api("POST", "/brightspace/connect", {
        reconnect: status === "expired",
      });
      // Brightspace sends the user back to /brightspace/success or /error.
      window.location.assign(authorizeUrl);
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  }

  async function disconnect() {
    const confirmed = window.confirm(
      "Disconnect Brightspace? This deletes every assignment imported from " +
        "Brightspace, including the ones you approved."
    );
    if (!confirmed) return;

    setBusy(true);
    setError("");
    try {
      await api("POST", "/brightspace/disconnect");
      setConnection({ status: "disconnected", courses: [] });
      onDisconnected();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function findAssignments(course) {
    setSyncingId(course.orgUnitId);
    setError("");
    try {
      const result = await api(
        "POST",
        `/brightspace/courses/${course.orgUnitId}/sync`
      );
      onCourseSynced(course, result);
    } catch (err) {
      if (err.reconnect) setConnection({ status: "expired", courses: [] });
      else setError(`${course.name}: ${err.message}`);
    } finally {
      setSyncingId(null);
    }
  }

  return (
    <div className="brightspace-source">
      <div className="source-card">
        <div>
          <h3>Brightspace</h3>
          <p>Assignments, quizzes, and discussions with due dates</p>
        </div>
        <span className={`source-status ${status}`}>
          {STATUS_LABELS[status]}
        </span>
      </div>

      {error && <p className="notice error" role="alert">{error}</p>}

      {status === "expired" && (
        <p className="notice">
          Your Brightspace session expired. Reconnect to keep importing.
          Your assignments won't be affected.
        </p>
      )}

      <div className="source-actions">
        {(status === "disconnected" || status === "expired") && (
          <button className="add-button" onClick={connect} disabled={working}>
            {status === "expired"
              ? "Reconnect Brightspace"
              : "Connect Brightspace"}
          </button>
        )}
        {status === "error" && (
          <button className="add-button" onClick={retry}>Try again</button>
        )}
        {(status === "connected" || status === "expired") && (
          <button
            className="reject-button"
            onClick={disconnect}
            disabled={working}
          >
            Disconnect
          </button>
        )}
      </div>

      {status === "connected" && (
        <>
          <h3>Your courses</h3>
          <p className="section-description">
            Pick a course to find its assignments. Nothing is added to your
            dashboard until you approve it.
          </p>

          {visibleCourses.length === 0 && (
            <p className="empty-state">
              {courses.length === 0
                ? "No courses found in Brightspace."
                : "No current courses found."}
            </p>
          )}

          {visibleCourses.map((course) => (
            <div className="source-card" key={course.orgUnitId}>
              <div>
                <h3>{course.name}</h3>
                {course.code && <p>{course.code}</p>}
              </div>
              <button
                className="approve-button"
                onClick={() => findAssignments(course)}
                disabled={working}
                aria-label={`Find assignments for ${course.name}`}
              >
                {syncingId === course.orgUnitId
                  ? "Finding…"
                  : "Find assignments"}
              </button>
            </div>
          ))}

          {pastCourses.length > 0 && (
            <button
              className="text-button"
              onClick={() => setShowPast((current) => !current)}
            >
              {showPast
                ? "Hide past and inactive courses"
                : `Show past and inactive courses (${pastCourses.length})`}
            </button>
          )}
        </>
      )}
    </div>
  );
}

export default BrightspaceSource;
