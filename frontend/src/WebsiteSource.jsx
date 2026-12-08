import { useRef, useState } from "react";
import { api } from "./api";

/**
 * Import assignments from a public course web page (syllabus, schedule),
 * or from a PDF the user uploads (a syllabus file, or a page saved as PDF
 * when Gather can't open it: sign-in, bot protection).
 *
 * Gather reads the page or file, an AI suggests the assignments it lists,
 * and they go to Review Imports. Nothing reaches the dashboard until
 * approved.
 *
 * Only the address (or file) is asked for up front. If the page doesn't say which
 * course it's for, or lists due dates by week number without the term's
 * dates, the server answers with needsDetails and this form then asks for
 * just those before the items are saved.
 *
 * onImported(result) runs after the suggestions are saved for review.
 */

// Must match MAX_PDF_BYTES in Backend/functions/src/handlers/websites.js.
const MAX_PDF_BYTES = 10 * 1024 * 1024;

function isPdf(file) {
  return file.type === "application/pdf" || /\.pdf$/i.test(file.name);
}

function WebsiteSource({ onImported }) {
  const [url, setUrl] = useState("");
  const [courseName, setCourseName] = useState("");
  const [termStart, setTermStart] = useState("");
  // {draftId, needsDetails, source} while waiting for missing details.
  const [draft, setDraft] = useState(null);
  const [pdfFile, setPdfFile] = useState(null);
  const fileInput = useRef(null);
  // What is in progress: null, "page", "pdf" or "details".
  const [working, setWorking] = useState(null);
  const [error, setError] = useState("");

  async function run(request, task) {
    setWorking(task);
    setError("");
    try {
      const result = await request();
      if (result.needsDetails) {
        setDraft(result);
        return;
      }
      setUrl("");
      setPdfFile(null);
      if (fileInput.current) fileInput.current.value = "";
      setCourseName("");
      setTermStart("");
      setDraft(null);
      onImported(result);
    } catch (err) {
      setError(err.message);
      // The held import is gone: start again from the address.
      if (err.status === 410) setDraft(null);
    } finally {
      setWorking(null);
    }
  }

  function importPage(event) {
    event.preventDefault();
    let address = url.trim();
    if (!address) return;
    if (!/^https?:\/\//i.test(address)) address = `https://${address}`;

    run(() =>
      api("POST", "/websites/import", {
        url: address,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      }),
      "page"
    );
  }

  function choosePdf(event) {
    const file = event.target.files?.[0] || null;
    setError("");
    if (file && !isPdf(file)) {
      setError("Choose a PDF file.");
      event.target.value = "";
      setPdfFile(null);
      return;
    }
    if (file && file.size > MAX_PDF_BYTES) {
      setError("That PDF is larger than the 10 MB limit.");
      event.target.value = "";
      setPdfFile(null);
      return;
    }
    setPdfFile(file);
  }

  function importPdf(event) {
    event.preventDefault();
    if (!pdfFile) return;
    const query = new URLSearchParams({
      fileName: pdfFile.name,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
    // Some systems give PDFs no type; the server needs application/pdf.
    const body = new Blob([pdfFile], { type: "application/pdf" });
    run(() => api("POST", `/websites/import-pdf?${query}`, body), "pdf");
  }

  function finish(skip) {
    run(() =>
      api("POST", "/websites/import/finish", {
        draftId: draft.draftId,
        courseName: skip ? null : courseName.trim() || null,
        termStart: skip ? null : termStart || null,
      }),
      "details"
    );
  }

  function saveDetails(event) {
    event.preventDefault();
    finish(false);
  }

  const needs = draft?.needsDetails;
  const pageName =
    draft?.source.title || draft?.source.file?.name || draft?.source.url;

  return (
    <div className="website-source">
      <div className="source-card">
        <div>
          <h3>Course Websites</h3>
          <p>
            Paste a syllabus or schedule page, or upload it as a PDF. AI
            suggests its assignments for you to review.
          </p>
        </div>
      </div>

      {!draft ? (
        <>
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

          <button
            className="add-button"
            type="submit"
            disabled={working || !url.trim()}
          >
            {working === "page" ? "Reading page…" : "Find assignments"}
          </button>
          {working === "page" && (
            <p className="section-description" role="status">
              This can take up to two minutes.
            </p>
          )}
        </form>

        <form className="website-form" onSubmit={importPdf}>
          <label htmlFor="website-pdf">Or upload a PDF</label>
          <input
            id="website-pdf"
            ref={fileInput}
            type="file"
            accept="application/pdf,.pdf"
            onChange={choosePdf}
            disabled={Boolean(working)}
            aria-describedby="website-pdf-help"
          />
          <p id="website-pdf-help" className="field-help">
            A syllabus or schedule, up to 10 MB. If Gather can't open a page,
            print it to PDF from your browser and upload that.
          </p>

          <button
            className="add-button"
            type="submit"
            disabled={Boolean(working) || !pdfFile}
          >
            {working === "pdf" ? "Reading PDF…" : "Find assignments in PDF"}
          </button>
          {working === "pdf" && (
            <p className="section-description" role="status">
              This can take up to two minutes.
            </p>
          )}
        </form>
        </>
      ) : (
        <form className="website-form" onSubmit={saveDetails}>
          <p className="section-description" role="status">
            Gather found assignments in {pageName}, but it doesn't say{" "}
            {needs.courseName && needs.termStart
              ? "which course it's for or when the term starts"
              : needs.courseName
                ? "which course it's for"
                : "when the term starts"}
            .
          </p>

          {needs.courseName && (
            <>
              <label htmlFor="website-course">Course name</label>
              <input
                id="website-course"
                type="text"
                maxLength={120}
                placeholder="e.g. CMSI 4071"
                value={courseName}
                onChange={(event) => setCourseName(event.target.value)}
                disabled={working}
                autoFocus
              />
            </>
          )}

          {needs.termStart && (
            <>
              <label htmlFor="website-term-start">Term start date</label>
              <input
                id="website-term-start"
                type="date"
                value={termStart}
                onChange={(event) => setTermStart(event.target.value)}
                disabled={working}
                aria-describedby="website-term-start-help"
                autoFocus={!needs.courseName}
              />
              <p id="website-term-start-help" className="field-help">
                The page lists due dates by week (“Week 5”). Week 1 is the
                week this date falls in; items without a day are due that
                Friday.
              </p>
            </>
          )}

          <div className="website-form-actions">
            <button
              className="add-button"
              type="submit"
              disabled={
                working ||
                !((needs.courseName && courseName.trim()) ||
                  (needs.termStart && termStart))
              }
            >
              {working ? "Saving…" : "Save for review"}
            </button>
            <button
              className="text-button"
              type="button"
              onClick={() => finish(true)}
              disabled={working}
            >
              Skip
            </button>
          </div>
        </form>
      )}

      {error && <p className="notice error" role="alert">{error}</p>}
    </div>
  );
}

export default WebsiteSource;
