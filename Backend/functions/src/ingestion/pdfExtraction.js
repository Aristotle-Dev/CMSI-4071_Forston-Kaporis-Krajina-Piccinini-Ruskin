const {PDFParse} = require("pdf-parse");

// A syllabus is a few pages; later pages are rarely schedules, and
// toPageText cuts the text off at ~60k characters anyway.
const MAX_PDF_PAGES = 40;
const MAX_TITLE = 200;

/**
 * Extracts text from a PDF while preserving pages and numbers
 * @param {Buffer} pdfBuffer  -The file contents
 * @return {Promise<Object>} -Extracted document information
 */
async function extractPdfText(pdfBuffer) {
  if (!Buffer.isBuffer(pdfBuffer) || pdfBuffer.length === 0) {
    throw new Error("A non-empty PDF buffer is required.");
  }

  const parser = new PDFParse({data: pdfBuffer});

  try {
    const result = await parser.getText();

    const pages = result.pages.map((page) => ({
      pageNumber: page.num,
      text: page.text.trim(),
    }));

    const hasText = pages.some((page) => page.text.length > 0);

    return {
      sourceType: "pdf",
      pageCount: result.total,
      pages,
      hasText,
    };
  } finally {
    await parser.destroy();
  }
}

/**
 * Keeps a PDF's line and cell breaks (a schedule's rows) while tidying the
 * spacing inside each line.
 *
 * @param {string} text
 * @return {string}
 */
function tidy(text) {
  return text.split("\n")
      .map((line) => line.replace(/[^\S\t]+/g, " ").replace(/ *\t */g, "\t").trim())
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
}

/**
 * A readable title: the PDF's own (minus "Microsoft Word - x.docx" style
 * noise), else the file name, else the last part of the URL.
 *
 * @param {string|undefined} metadataTitle
 * @param {string|null} fileName
 * @param {string|null} sourceUrl
 * @return {string}
 */
function pickTitle(metadataTitle, fileName, sourceUrl) {
  const withoutExtension = (name) => name.replace(/\.(pdf|docx?|pptx?|pages|odt)$/i, "").trim();
  const fromMetadata = typeof metadataTitle === "string" ?
    withoutExtension(metadataTitle.replace(/^Microsoft (Word|PowerPoint) - /i, "")) : "";
  let fromUrl = "";
  if (sourceUrl) {
    try {
      fromUrl = decodeURIComponent(new URL(sourceUrl).pathname.split("/").filter(Boolean).pop() || "");
    } catch {
      fromUrl = "";
    }
  }
  const title = fromMetadata || withoutExtension(fileName || "") || withoutExtension(fromUrl);
  return title.replace(/\s+/g, " ").slice(0, MAX_TITLE);
}

/**
 * User-facing message for a PDF that can't be read.
 *
 * @param {Error} error From pdf-parse.
 * @return {Error}
 */
function readableError(error) {
  if (error?.name === "PasswordException") {
    return new Error("The PDF is password-protected. Remove the password and try again.");
  }
  return new Error("The file isn't a readable PDF.");
}

/**
 * Reads a PDF into the same structure extractHtml() gives a web page, so
 * the rest of the import pipeline (toPageText, the LLM) works unchanged.
 * Each page's text is one block; in a multi-page PDF it is preceded by a
 * "Page N" heading so the LLM's evidence can be found again.
 *
 * @param {Buffer} pdfBuffer
 * @param {Object} [options]
 * @param {string|null} [options.sourceUrl] Where the PDF was downloaded from.
 * @param {string|null} [options.fileName] Name of an uploaded file.
 * @param {number} [options.maxPages]
 * @return {Promise<Object>} {schemaVersion, sourceType: "pdf", sourceUrl,
 *   title, blocks, links, hasText, pageCount, warnings}
 */
async function extractPdf(pdfBuffer, {sourceUrl = null, fileName = null, maxPages = MAX_PDF_PAGES} = {}) {
  if (!Buffer.isBuffer(pdfBuffer) || pdfBuffer.length === 0) {
    throw new Error("A non-empty PDF buffer is required.");
  }
  const parser = new PDFParse({data: pdfBuffer});
  let info;
  let result;
  try {
    info = await parser.getInfo();
    result = await parser.getText({first: maxPages});
  } catch (error) {
    throw readableError(error);
  } finally {
    await parser.destroy();
  }

  const pages = result.pages.map((page) => ({num: page.num, text: tidy(page.text || "")}));
  const multiPage = result.total > 1;
  const blocks = [];
  for (const page of pages) {
    if (!page.text) continue;
    if (multiPage) blocks.push({id: `block-${blocks.length + 1}`, type: "heading", level: 2, text: `Page ${page.num}`});
    blocks.push({id: `block-${blocks.length + 1}`, type: "paragraph", text: page.text});
  }
  const warnings = [];
  if (result.total > maxPages) warnings.push(`Only the first ${maxPages} pages of the PDF were read.`);
  const hasText = pages.some((page) => page.text);
  if (!hasText) warnings.push("No text found; the PDF may be scanned images.");

  return {
    schemaVersion: 1,
    sourceType: "pdf",
    sourceUrl,
    title: pickTitle(info?.info?.Title, fileName, sourceUrl),
    blocks,
    links: [],
    hasText,
    pageCount: result.total,
    warnings,
  };
}

module.exports = {extractPdfText, extractPdf, MAX_PDF_PAGES};
