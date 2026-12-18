/**
 * Test driver for the integration tests.
 *
 * startApi() serves the real Cloud Function (index.js `exports.api`, with
 * every router mounted) on a free local port. Calls to outside services
 * (Brightspace, D2L OAuth, Gemini) go through global.fetch, which
 * stubFetch() replaces with scripted responses; requests to the local
 * server still go out.
 *
 * Two data back ends, chosen by the environment:
 *  - default: the in-memory Firestore and Auth stubs (fakeFirestore.js);
 *  - FIRESTORE_EMULATOR_HOST set (`npm run test:emulator`): the real
 *    Firestore and Auth emulators, with real Firebase ID tokens.
 * Both expose the same `fakes` interface, so the suites run unchanged; the
 * helpers are async in emulator mode, so tests always `await` them.
 */

const http = require("node:http");
const {install, prepareEnv} = require("./fakeFirestore");

const realFetch = global.fetch;
const usingEmulator = !!process.env.FIRESTORE_EMULATOR_HOST;

/**
 * @return {Promise<{fakes: Object, request: Function, close: Function, baseUrl: string}>}
 */
async function startApi() {
  const fakes = usingEmulator ? await emulatorBackend() : install();
  const {api} = require("../../index.js");
  const server = http.createServer(api);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  /**
   * Calls the API. `token` becomes a Bearer header (a label given to
   * fakes.auth.addUser, or any other string to test a bad token); `json`
   * is sent as a JSON body; `body`/`type` send raw bytes.
   */
  async function request(method, path, {token, json, body, type, headers = {}} = {}) {
    const init = {method, headers: {...headers}, redirect: "manual"};
    if (token) init.headers.Authorization = `Bearer ${fakes.auth.idTokenFor?.(token) ?? token}`;
    if (json !== undefined) {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(json);
    } else if (body !== undefined) {
      init.headers["Content-Type"] = type;
      init.body = body;
    }
    const res = await realFetch(baseUrl + path, init);
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    return {status: res.status, data, headers: res.headers};
  }

  const close = () => new Promise((resolve) => server.close(resolve));
  return {fakes, request, close, baseUrl};
}

/**
 * The real Firestore and Auth emulators behind the same interface as the
 * in-memory stubs. Clears both emulators first.
 */
async function emulatorBackend() {
  prepareEnv();
  process.env.GCLOUD_PROJECT = process.env.GCLOUD_PROJECT || "demo-gather";
  const projectId = process.env.GCLOUD_PROJECT;
  const firestoreHost = process.env.FIRESTORE_EMULATOR_HOST;
  const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST;
  if (!authHost) throw new Error("FIREBASE_AUTH_EMULATOR_HOST is not set; start the Auth emulator too.");
  const {admin, db} = require("../../src/config.js");

  const emulatorCall = async (url, init) => {
    const res = await realFetch(url, init);
    if (!res.ok) throw new Error(`Emulator call failed (${res.status}): ${await res.text()}`);
    return res.json();
  };

  async function walk(collections, out) {
    for (const collection of collections) {
      for (const ref of await collection.listDocuments()) {
        const snap = await ref.get();
        if (snap.exists) out[ref.path] = snap.data();
        await walk(await ref.listCollections(), out);
      }
    }
  }

  const fakeDb = {
    doc: (path) => db.doc(path),
    collection: (name) => db.collection(name),
    async reset() {
      await emulatorCall(`http://${firestoreHost}/emulator/v1/projects/${projectId}/databases/(default)/documents`,
          {method: "DELETE"});
    },
    async seed(path, data) {
      await db.doc(path).set(data);
    },
    async get(path) {
      const snap = await db.doc(path).get();
      return snap.exists ? snap.data() : undefined;
    },
    async dump(prefix = "") {
      const out = {};
      await walk(await db.listCollections(), out);
      return Object.fromEntries(Object.entries(out)
          .filter(([path]) => path.startsWith(prefix))
          .sort(([a], [b]) => a.localeCompare(b)));
    },
    set failWritesTo(_) {
      throw new Error("Simulated outages need the in-memory stub; skip this test when usingEmulator.");
    },
  };

  const idTokens = new Map();
  const fakeAuth = {
    /** Creates the user in the Auth emulator and signs in for a real ID token. */
    async addUser(label, {uid, email = null, name = null}) {
      await admin.auth().createUser({uid, ...(email && {email}), ...(name && {displayName: name})});
      const customToken = await admin.auth().createCustomToken(uid);
      const {idToken} = await emulatorCall(
          `http://${authHost}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=demo-key`,
          {method: "POST", headers: {"Content-Type": "application/json"},
            body: JSON.stringify({token: customToken, returnSecureToken: true})});
      idTokens.set(label, idToken);
    },
    idTokenFor: (label) => idTokens.get(label),
  };

  await emulatorCall(`http://${authHost}/emulator/v1/projects/${projectId}/accounts`, {method: "DELETE"});
  await fakeDb.reset();
  return {db: fakeDb, auth: fakeAuth, admin};
}

/**
 * Replaces global.fetch for outside URLs. `routes` is a list of
 * [matcher, handler]: the matcher is a string prefix or RegExp tested
 * against the URL; the handler gets (url, init) and returns a Response (or
 * a plain object, sent as JSON with status 200). Each call is recorded in
 * the returned `calls` array. Unmatched outside URLs fail the test.
 *
 * @param {Array<[string|RegExp, Function]>} routes
 * @return {{calls: Array<{url: string, init: Object}>, restore: Function}}
 */
function stubFetch(routes) {
  const calls = [];
  global.fetch = async (input, init = {}) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith("http://127.0.0.1")) return realFetch(input, init);
    calls.push({url, init});
    for (const [match, handler] of routes) {
      if (typeof match === "string" ? url.startsWith(match) : match.test(url)) {
        const out = await handler(url, init);
        return out instanceof Response ? out : jsonResponse(out);
      }
    }
    throw new Error(`Unexpected outside request in test: ${url}`);
  };
  return {calls, restore: () => {
    global.fetch = realFetch;
  }};
}

function jsonResponse(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status, headers: {"Content-Type": "application/json", ...headers},
  });
}

/** A Gemini generateContent reply whose answer text is `answer` as JSON. */
function geminiReply(answer) {
  return jsonResponse({
    candidates: [{content: {parts: [{text: JSON.stringify(answer)}]}, finishReason: "STOP"}],
  });
}

module.exports = {startApi, stubFetch, jsonResponse, geminiReply, realFetch, usingEmulator};
