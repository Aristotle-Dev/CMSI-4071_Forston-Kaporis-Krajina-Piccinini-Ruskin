const {test} = require("node:test");
const assert = require("node:assert/strict");
const {extractPdf} = require("../src/ingestion/pdfExtraction");
const {toPageText} = require("../src/ingestion/pageText");

/**
 * Builds a small, valid PDF: one page per entry of `pages`, each a list of
 * text lines, optionally with an Info /Title.
 *
 * @param {string[][]} pages
 * @param {string} [title]
 * @return {Buffer}
 */
function makePdf(pages, title) {
  const escape = (text) => text.replace(/[\\()]/g, (c) => `\\${c}`);
  const objects = [];
  const pageIds = pages.map((_, i) => 4 + i * 2);
  objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pages.length} >>`;
  objects[3] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";
  pages.forEach((lines, i) => {
    const id = pageIds[i];
    const stream = lines.map((line, j) => `BT /F1 12 Tf 72 ${720 - j * 20} Td (${escape(line)}) Tj ET`).join("\n");
    objects[id] = "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] " +
      `/Resources << /Font << /F1 3 0 R >> >> /Contents ${id + 1} 0 R >>`;
    objects[id + 1] = `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`;
  });
  const infoId = objects.length;
  if (title) objects[infoId] = `<< /Title (${escape(title)}) >>`;

  let out = "%PDF-1.4\n";
  const offsets = [];
  for (let id = 1; id < objects.length; id++) {
    offsets[id] = Buffer.byteLength(out, "latin1");
    out += `${id} 0 obj\n${objects[id]}\nendobj\n`;
  }
  const xref = Buffer.byteLength(out, "latin1");
  out += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  out += offsets.slice(1).map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  out += `trailer\n<< /Size ${objects.length} /Root 1 0 R${title ? ` /Info ${infoId} 0 R` : ""} >>\n`;
  out += `startxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

test("a multi-page PDF becomes page headings and text, in the web page structure", async () => {
  const pdf = makePdf([
    ["CMSI 4071 Syllabus", "Fall 2026"],
    ["Schedule", "Homework 1 due Sep 10", "Project proposal due Sep 24"],
  ], "Microsoft Word - CMSI 4071 Syllabus.docx");
  const page = await extractPdf(pdf, {fileName: "syllabus.pdf"});

  assert.equal(page.sourceType, "pdf");
  assert.equal(page.sourceUrl, null);
  assert.equal(page.title, "CMSI 4071 Syllabus");
  assert.equal(page.pageCount, 2);
  assert.equal(page.hasText, true);
  assert.deepEqual(page.links, []);
  assert.deepEqual(page.warnings, []);
  assert.deepEqual(page.blocks.map((b) => b.type), ["heading", "paragraph", "heading", "paragraph"]);
  assert.equal(page.blocks[2].text, "Page 2");

  const {text} = toPageText(page);
  assert.match(text, /## Page 1\nCMSI 4071 Syllabus\nFall 2026/);
  assert.match(text, /## Page 2\nSchedule\nHomework 1 due Sep 10\nProject proposal due Sep 24/);
});

test("PDF titles fall back to the file name, then the URL", async () => {
  const pdf = makePdf([["Week 1: Intro"]]);
  const upload = await extractPdf(pdf, {fileName: "Spring Schedule.pdf"});
  assert.equal(upload.title, "Spring Schedule");
  // One page: no "Page 1" heading.
  assert.deepEqual(upload.blocks.map((b) => b.type), ["paragraph"]);

  const linked = await extractPdf(pdf, {sourceUrl: "https://a.example/files/CMSI%204071%20Schedule.pdf"});
  assert.equal(linked.title, "CMSI 4071 Schedule");
  assert.equal(linked.sourceUrl, "https://a.example/files/CMSI%204071%20Schedule.pdf");
});

test("only the first maxPages pages are read, with a warning", async () => {
  const pdf = makePdf([["One"], ["Two"], ["Three"]]);
  const page = await extractPdf(pdf, {maxPages: 2});
  assert.equal(page.pageCount, 3);
  assert.deepEqual(page.blocks.filter((b) => b.type === "heading").map((b) => b.text), ["Page 1", "Page 2"]);
  assert.deepEqual(page.warnings, ["Only the first 2 pages of the PDF were read."]);
});

test("a PDF without text (e.g. a scan) has hasText false", async () => {
  const page = await extractPdf(makePdf([[]]));
  assert.equal(page.hasText, false);
  assert.deepEqual(page.blocks, []);
});

test("unreadable input gives a message for the user", async () => {
  await assert.rejects(extractPdf(Buffer.alloc(0)), /non-empty PDF buffer/);
  await assert.rejects(extractPdf(Buffer.from("This is not a PDF.")), /isn't a readable PDF/);
});
