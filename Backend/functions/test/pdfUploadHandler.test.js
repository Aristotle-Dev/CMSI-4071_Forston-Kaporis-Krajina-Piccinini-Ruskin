const {test} = require("node:test");
const assert = require("node:assert/strict");
const {importPdfHandler, MAX_PDF_BYTES} = require("../src/handlers/websites");

// Only the checks made before any import work; those need no Firebase.
function call({user = {uid: "u1"}, type = "application/pdf", rawBody, body, query = {}} = {}) {
  const req = {
    user, rawBody, body, query,
    is: (expected) => (type === expected ? expected : false),
  };
  const res = {
    status(code) {
      this.code = code;
      return this;
    },
    json(data) {
      this.data = data;
      return this;
    },
  };
  return importPdfHandler(req, res).then(() => res);
}

test("PDF upload handler rejects unauthenticated, non-PDF, empty and oversized uploads", async () => {
  assert.equal((await call({user: null})).code, 401);
  assert.equal((await call({type: "application/json", body: {}})).code, 415);
  assert.equal((await call({rawBody: Buffer.alloc(0)})).code, 400);
  assert.equal((await call({})).code, 400);
  const tooBig = await call({body: Buffer.alloc(MAX_PDF_BYTES + 1)});
  assert.equal(tooBig.code, 413);
  assert.match(tooBig.data.error, /10 MB/);
});

test("PDF upload handler validates the details in the query", async () => {
  const res = await call({rawBody: Buffer.from("%PDF-1.4"), query: {termStart: "2026-02-30"}});
  assert.equal(res.code, 400);
  assert.match(res.data.error, /Term start date/);
});
