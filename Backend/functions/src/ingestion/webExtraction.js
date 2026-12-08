const cheerio = require("cheerio");
const {fetchWebsite, validateUrl} = require("./webFetch");
const {extractPdf} = require("./pdfExtraction");

const MAX_HTML_BYTES = 2 * 1024 * 1024;
const MAX_BLOCKS = 10000;
const BOUNDARIES = new Set(["div", "section", "article", "main", "header", "footer",
  "p", "ul", "ol", "li", "blockquote", "pre", "h1", "h2", "h3", "h4", "h5", "h6"]);

function clean(text) {
  return text.replace(/\s+/g, " ").trim();
}

function safeLink(value, base) {
  try {
    const resolved = new URL(value, base);
    const checked = validateUrl(resolved.href);
    checked.hash = resolved.hash;
    return checked.href;
  } catch {
    return null;
  }
}

/**
 * Parse HTML without network access or script execution
 * Table cells retain their original row/column spans
 */
function extractHtml(html, sourceUrl, contentType = "") {
  const url = validateUrl(sourceUrl).href;
  if (!(typeof html === "string" || Buffer.isBuffer(html))) {
    throw new Error("HTML must be a string or Buffer.");
  }
  if (Buffer.byteLength(html) > MAX_HTML_BYTES) throw new Error("HTML is too large.");
  const charset = /charset\s*=\s*["']?([^\s;"']+)/i.exec(contentType)?.[1];
  const $ = Buffer.isBuffer(html) ?
    cheerio.loadBuffer(html, {encoding: {transportLayerEncodingLabel: charset}}) :
    cheerio.load(html);
  const title = clean($("title").first().text());
  const base = safeLink($("base[href]").first().attr("href") || url, url) || url;
  $("script, style, template, noscript, iframe, object, svg, nav, [hidden], [aria-hidden='true']").remove();
  $("br").replaceWith("\n");
  const blocks = [];
  const links = [];
  const warnings = ["Static HTML only: JavaScript-rendered content and CSS visibility are not evaluated."];
  const add = (block) => {
    if (blocks.length >= MAX_BLOCKS) throw new Error("HTML contains too many content blocks.");
    blocks.push({id: `block-${blocks.length + 1}`, ...block});
  };
  const linksIn = (element) => $(element).find("a[href]").toArray().map((a) => ({
    text: clean($(a).text()), url: safeLink($(a).attr("href"), base),
  })).filter((link) => link.url);
  const span = (value) => {
    const n = Number(value);
    return Number.isInteger(n) && n >= 0 && n <= 1000 ? n : 1;
  };
  const tableBlock = (table) => {
    const rows = $(table).find("tr").toArray()
        .filter((row) => $(row).closest("table")[0] === table)
        .map((row) => $(row).children("th, td").toArray().map((cell) => ({
          text: clean($(cell).text()),
          header: cell.name === "th",
          rowSpan: span($(cell).attr("rowspan")),
          colSpan: Math.max(1, span($(cell).attr("colspan"))),
          links: linksIn(cell),
        })));
    add({type: "table", caption: clean($(table).children("caption").text()), rows});
    if ($(table).find("table").length) warnings.push("A nested table is included as cell text.");
  };
  // Explicit enter/exit events avoid recursion on deeply nested input.
  const stack = [{node: $("body")[0], exit: false}];
  let text = "";
  let context = {type: "paragraph"};
  const flush = () => {
    const value = clean(text);
    if (value) add({...context, text: value});
    text = "";
  };
  while (stack.length) {
    const event = stack.pop();
    const node = event.node;
    if (!node) continue;
    if (event.exit) {
      flush();
      context = event.previous;
      continue;
    }
    if (node.type === "text") {
      text += node.data;
      continue;
    }
    const tag = node.name;
    if (tag === "table") {
      flush();
      tableBlock(node);
      links.push(...linksIn(node));
      continue;
    }
    if (tag === "a" && node.attribs.href) {
      const target = safeLink(node.attribs.href, base);
      if (target) links.push({text: clean($(node).text()), url: target});
    }
    if (BOUNDARIES.has(tag)) {
      flush();
      const previous = context;
      context = /^h[1-6]$/.test(tag) ? {type: "heading", level: Number(tag[1])} :
        {type: tag === "li" ? "listItem" : "paragraph"};
      stack.push({node, exit: true, previous});
    }
    for (let i = (node.children || []).length - 1; i >= 0; i--) {
      stack.push({node: node.children[i], exit: false});
    }
  }
  flush();
  const hasText = blocks.some((block) => block.text ||
    block.caption || block.rows?.some((row) => row.some((cell) => cell.text)));
  if (!hasText) warnings.push("No usable text found; the page may require JavaScript or authentication.");
  return {
    schemaVersion: 1, sourceType: "website", sourceUrl: url, title,
    blocks, links, hasText, warnings: [...new Set(warnings)],
  };
}

/**
 * Fetches a URL and extracts it: a web page with extractHtml(), a PDF
 * (e.g. a linked syllabus) with extractPdf(). Both give the same shape.
 */
async function extractWebsite(url) {
  const result = await fetchWebsite(url);
  const page = result.kind === "pdf" ?
    await extractPdf(result.body, {sourceUrl: result.sourceUrl}) :
    extractHtml(result.body, result.sourceUrl, result.contentType);
  return {requestedUrl: result.requestedUrl, ...page};
}

module.exports = {extractHtml, extractWebsite};

