/**
 * Lists the pages the LLM may ask Gather to read after the main page.
 *
 * The LLM picks from this numbered list by number, so it can never make up
 * a URL. Only structural rules apply here; deciding which page is useful is
 * left to the LLM:
 *   - same site (host) as the main page;
 *   - looks like a web page or a PDF (no .docx, .java, ... files, which
 *     webFetch would refuse anyway);
 *   - the page's parent folders are added, because a course's home page
 *     (often the one with real dates) is frequently not linked from its
 *     sub-pages.
 */

const MAX_CANDIDATES = 60;
const MAX_LINK_TEXT = 100;
// A last path segment with one of these extensions (or none) is a page.
// PDFs count: a course page often links its syllabus or schedule as one.
const PAGE_EXTENSIONS = new Set(["", "html", "htm", "xhtml", "shtml", "php", "asp", "aspx", "jsp", "cfm", "pdf"]);

function extensionOf(pathname) {
  const last = pathname.split("/").pop();
  const dot = last.lastIndexOf(".");
  return dot > 0 ? last.slice(dot + 1).toLowerCase() : "";
}

function withoutHash(value) {
  const url = new URL(value);
  url.hash = "";
  return url;
}

/**
 * Parent folders of `url`, nearest first, ending with the site root.
 * "/a/b/page.html" → ["/a/b/", "/a/", "/"]; "/a/b/" → ["/a/", "/"].
 *
 * @param {URL} url
 * @return {string[]}
 */
function parentFolders(url) {
  const segments = url.pathname.split("/").filter(Boolean);
  const folders = [];
  // Dropping the last segment (a file, or the folder itself) gives the parent.
  for (let i = segments.length - 1; i >= 0; i--) {
    const path = i ? `/${segments.slice(0, i).join("/")}/` : "/";
    folders.push(new URL(path, url.origin).href);
  }
  return folders;
}

/**
 * @param {{sourceUrl: string, requestedUrl?: string,
 *   links?: Array<{text: string, url: string}>}} page From extractWebsite().
 * @param {{max?: number}} [options]
 * @return {Array<{n: number, text: string, url: string}>}
 */
function candidateLinks(page, {max = MAX_CANDIDATES} = {}) {
  const here = withoutHash(page.sourceUrl);
  const skip = new Set([here.href]);
  if (page.requestedUrl) {
    try {
      skip.add(withoutHash(page.requestedUrl).href);
    } catch {
      // Not a URL; nothing to skip.
    }
  }

  const byUrl = new Map();
  const add = (value, text) => {
    let url;
    try {
      url = withoutHash(value);
    } catch {
      return;
    }
    if (url.host !== here.host || skip.has(url.href)) return;
    if (!PAGE_EXTENSIONS.has(extensionOf(url.pathname))) return;
    const label = String(text || "").replace(/\s+/g, " ").trim().slice(0, MAX_LINK_TEXT);
    const existing = byUrl.get(url.href);
    if (!existing) byUrl.set(url.href, {text: label, url: url.href});
    else if (!existing.text && label) existing.text = label;
  };

  // Parent folders first, so the cap below never drops them.
  for (const folder of parentFolders(here)) {
    add(folder, new URL(folder).pathname === "/" ? "(site home page)" : "(parent folder of this page)");
  }
  for (const link of page.links || []) add(link.url, link.text);

  return [...byUrl.values()].slice(0, max).map((link, i) => ({n: i + 1, ...link}));
}

module.exports = {candidateLinks, parentFolders, MAX_CANDIDATES};
