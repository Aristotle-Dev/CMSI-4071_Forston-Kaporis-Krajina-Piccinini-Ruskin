/**
 * Turns the structured output of extractHtml() into plain text for an LLM.
 *
 * Headings become Markdown headings, list items become "- " lines, and
 * tables become "| a | b |" rows. Row/column spans are expanded so every
 * row of a schedule table carries its own date (schedules often merge the
 * date cell across several rows).
 */

// ~15k tokens: plenty for a syllabus, well inside free-tier limits.
const MAX_PAGE_CHARS = 60000;

// rowSpan 0 means "to the end of the table" in HTML; cap it like extractHtml.
const MAX_SPAN = 1000;

/**
 * Expands a table's rows (cells with rowSpan/colSpan) into a text grid.
 *
 * @param {Array<Array<{text: string, rowSpan: number, colSpan: number}>>} rows
 * @return {string[][]} Rows of cell text.
 */
function expandTable(rows) {
  const grid = [];
  // carry[r][c] = text a rowspan cell above pushes into row r, column c.
  const carry = [];
  rows.forEach((cells, r) => {
    const out = [];
    const pending = carry[r] || [];
    let c = 0;
    const fillCarried = () => {
      while (pending[c] !== undefined) {
        out[c] = pending[c];
        c++;
      }
    };
    for (const cell of cells) {
      fillCarried();
      const colSpan = Math.min(Math.max(1, cell.colSpan || 1), MAX_SPAN);
      const rowSpan = cell.rowSpan === 0 ? rows.length - r : Math.min(Math.max(1, cell.rowSpan || 1), MAX_SPAN);
      for (let j = 0; j < colSpan; j++) {
        out[c + j] = j === 0 ? cell.text : "";
        for (let k = 1; k < rowSpan && r + k < rows.length; k++) {
          (carry[r + k] = carry[r + k] || [])[c + j] = cell.text;
        }
      }
      c += colSpan;
    }
    fillCarried();
    // Columns only covered by carried cells further right.
    pending.forEach((text, col) => {
      if (out[col] === undefined) out[col] = text;
    });
    grid.push(Array.from(out, (text) => text ?? ""));
  });
  return grid;
}

/**
 * @param {Object} extraction Result of extractHtml()/extractWebsite().
 * @param {{maxChars?: number}} [options]
 * @return {{text: string, truncated: boolean}}
 */
function toPageText(extraction, {maxChars = MAX_PAGE_CHARS} = {}) {
  const lines = [];
  for (const block of extraction.blocks || []) {
    if (block.type === "heading") {
      lines.push("", `${"#".repeat(block.level || 1)} ${block.text}`);
    } else if (block.type === "listItem") {
      lines.push(`- ${block.text}`);
    } else if (block.type === "table") {
      lines.push("");
      if (block.caption) lines.push(`Table: ${block.caption}`);
      for (const row of expandTable(block.rows || [])) {
        if (row.some((text) => text)) lines.push(`| ${row.join(" | ")} |`);
      }
      lines.push("");
    } else if (block.text) {
      lines.push(block.text);
    }
  }
  const text = lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  if (text.length <= maxChars) return {text, truncated: false};
  return {text: text.slice(0, maxChars), truncated: true};
}

module.exports = {toPageText, expandTable, MAX_PAGE_CHARS};
