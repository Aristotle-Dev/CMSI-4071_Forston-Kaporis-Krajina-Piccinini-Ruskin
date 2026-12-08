import { useState } from "react";
import { api } from "./api";

/**
 * Import assignments from a public course web page (syllabus, schedule).
 *
 * Gather reads the page, an AI suggests the assignments it lists, and they
 * go to Review Imports. Nothing reaches the dashboard until approved.
 *
 * onImported(result) runs after the suggestions are saved for review.
 */
function WebsiteSource({ onImported }) {
  const [url, setUrl] = useState("");
  const [courseName, setCourseName] = useState("");
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");

  async function importPage(event) {
    event.preventDefault();
    let address = url.trim();
    if (!address) return;
    if (!/^https?:\/\//i.test(address)) address = `https://${address}`;

    setWorking(true);
    setError("");
    try {
      const result = await api("POST", "/websites/import", {
        url: address,
        courseName: courseName.trim() || null,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      });
      setUrl("");
      setCourseName("");
      onImported(result);
    } catch (err) {
      setError(err.message);
    } finally {
      setWorking(false);
    }
  }

  return (
    <div className="website-source">
      <div className="source-card">
        <div>
          <h3>Course Websites</h3>
          <p>
            Paste a syllabus or schedule page. AI suggests its assignments
            for you to review.
          </p>
        </div>
      </div>

      <form className="website-form" onSubmit={importPage}>
        <label htmlFor="website-url">Page address</label>
        <input
          id="website-url"
          type="text"
          inputMode="url"
          autoComplete="url"
          placeholder="https://professor.example.edu/cmsi4071/schedule"
          value={url}
          onChange={(event) => setUrl(event.target.value)}
          disabled={working}
          required
        />

        <label htmlFor="website-course">Course name (optional)</label>
        <input
          id="website-course"
          type="text"
          maxLength={120}
          placeholder="e.g. CMSI 4071"
          value={courseName}
          onChange={(event) => setCourseName(event.target.value)}
          disabled={working}
        />

        <button
          className="add-button"
          type="submit"
          disabled={working || !url.trim()}
        >
          {working ? "Reading page…" : "Find assignments"}
        </button>
        {working && (
          <p className="section-description" role="status">
            This can take up to two minutes.
          </p>
        )}
      </form>

      {error && <p className="notice error" role="alert">{error}</p>}
    </div>
  );
}

export default WebsiteSource;
