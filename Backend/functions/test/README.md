# Gather tests

Run from `Backend/functions`:

| Command | Runs |
|---|---|
| `npm test` | every backend suite (unit, integration and the original ingestion tests) |
| `npm run test:unit` | `test/unit/` |
| `npm run test:integration` | `test/integration/` |
| `npm run test:emulator` | `test/integration/` against the real Firestore and Auth emulators (needs Java and firebase-tools; about 1 minute) |

Frontend helpers: `npm test` in `frontend/` (runs `frontend/test/`).

By default everything runs offline in a few seconds, with no Firebase project, emulator, Brightspace account or Gemini key. `test:emulator` runs the same integration suites with real Firestore (transactions, queries, error codes) and real Firebase ID tokens. Only the simulated-outage test is skipped there. Set `DEBUG_TESTS=1` to see the app's console output.

## Stubs and drivers

| File | Role |
|---|---|
| `support/fakeFirestore.js` | **Stub** for `src/config.js`: an in-memory Firestore (documents, queries, batches, transactions, field values) and Firebase Auth (`verifyIdToken`). It also sets test values for the secrets and environment variables. |
| `support/harness.js` | **Driver** that serves the real `index.js` Cloud Function on a local port. `stubFetch()` scripts the outside services (D2L OAuth, the Brightspace API, Gemini) and records every call. |
| `support/makePdf.js` | Builds small, real PDFs for the upload tests. |

## 10.1 Unit tests (`test/unit/`)

Each suite tests one module in isolation, with pass and fail inputs.

| Suite | Module | Covers |
|---|---|---|
| `crypto.test.js` | `helpers/crypto.js` | PKCE (RFC 7636 vector), state, AES-GCM round trip, tamper detection, bad keys |
| `authMiddleware.test.js` | `middleware/auth.js` | valid token, missing/malformed header, invalid token → 401 |
| `assignments.test.js` | `helpers/assignments.js` | create defaults and date parsing, per-user reads, update/delete, NOT_FOUND |
| `assignmentReview.test.js` | `helpers/assignmentReview.js` | snapshot diff, edit validation, import states (created/refreshed/changed/unchanged/skippedRejected), approve/reject, 400/404/409 |
| `users.test.js` | `helpers/users.js` | profile create vs. retrieve, calendar URL merge |
| `auditLog.test.js` | `helpers/auditLog.js` | counter keys, records and daily counters, request context, fetch logging, write failures |
| `brightspaceTokens.test.js` | `helpers/brightspaceTokens.js` | single-use state, encrypted storage, access-token cache, refresh lock, stale claims |
| `brightspaceClient.test.js` | `helpers/brightspaceClient.js` | config errors, authorize URL, code exchange, refresh errors |
| `brightspaceApi.test.js` | `helpers/brightspaceApi.js` | event mapping, origin check, 429 retry, 401 token discard, paging, per-course errors |

The ingestion modules (`webFetch`, `webExtraction`, `pageText`, `pdfExtraction`, `llmExtraction`, `linkCandidates`) are unit-tested by the earlier suites in `test/*.test.js`.

## 10.2 Integration tests (`test/integration/`)

Modules are combined bottom-up. Each suite drives HTTP requests through the deployed entry point (`index.js`), with only Firebase and outside services stubbed.

| Suite | Modules combined | Covers |
|---|---|---|
| `assignmentsApi.test.js` | AuthGuard + assignment routes + AssignmentService + Firestore | CRUD life cycle, 400/401, per-user isolation, review fields locked |
| `usersApi.test.js` | AuthGuard + user routes + UserService | 201 then 200 login, 404 profile, 400 URL, 500 on outage |
| `reviewApi.test.js` | the above + ReviewService | review queue, approve/reject one or many, 207 mixed results, 404/409/400 |
| `brightspaceFlow.test.js` | the above + OAuth client + TokenStore + Brightspace API client + AuditLogger | connect → callback → status → sync → review → re-sync change → course sync → disconnect; callback errors, 401 reconnect, 502/503, audit trail |
| `importFlow.test.js` | the above + PDF/web extraction + LLM extraction + ImportService | PDF → Gemini → review queue, re-import idempotence, drafts and finish (410), daily limit 429, Gemini errors 429/422/502, blocked private URLs |

## 10.3 Module dependencies

```
routes ─► middleware/auth ─► config (Firebase Auth)
   │
   └─► handlers ─► helpers/assignments ─────────────► config (Firestore)
                ├► helpers/users ────────────────────► config
                ├► helpers/assignmentReview ─► helpers/assignments
                ├► helpers/brightspaceApi ─► brightspaceClient ─► auditLog ─► fetch (D2L)
                │                         └► brightspaceTokens ─► crypto ─► params (secret)
                └► helpers/websiteImport ─► ingestion/* ─► fetch (web, Gemini)
                                          └► helpers/assignmentReview
```

The integration order follows this graph from the leaves up: Firestore helpers, then the review service, then Brightspace, then import.

## Not covered automatically

- **Real Brightspace and Gemini.** Both are scripted with `stubFetch`. Signing in to Brightspace needs a real LMU account and a browser consent page, so check it by hand on the test site (`lmutest.brightspace.com`). `src/routes/brightspaceTester.js` is a manual test page for this, but `index.js` doesn't mount it at the moment.
- **Firestore indexes and security rules.** The emulator doesn't enforce indexes. The `brightspaceAuth.state` collection-group index the OAuth callback needs is in `firestore.indexes.json`.
