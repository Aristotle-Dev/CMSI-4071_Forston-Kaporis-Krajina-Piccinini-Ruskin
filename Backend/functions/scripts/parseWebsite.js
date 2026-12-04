const {extractWebsite} = require("../src/ingestion/webExtraction");

async function main() {
  const url = process.argv[2];
  if (!url) throw new Error("Usage: node scripts/parseWebsite.js <http-or-https-url>");
  const result = await extractWebsite(url);
  console.log(JSON.stringify(result, null, 2));
  if (!result.hasText) console.error("No usable text found in the static HTML.");
}

main().catch((error) => {
  console.error("Website extraction failed:", error.message);
  process.exitCode = 1;
});
