/**
 * In-memory stand-in for Cloud Firestore and Firebase Auth, used as a stub
 * by the unit and integration tests so they run offline, without the
 * emulator or a Google Cloud project.
 *
 * It supports the subset of the Admin SDK that Gather uses: documents and
 * subcollections, set (with merge), update (including dotted paths),
 * delete, where("field", "==", value) queries, limit, collectionGroup,
 * getAll, listDocuments, batches, transactions, and the serverTimestamp,
 * increment and delete field values. Timestamps are the real Admin SDK
 * Timestamp class, so `instanceof` checks in the code under test work.
 *
 * Call install() at the top of a test file, before requiring anything from
 * src/. It puts the fake in the require cache in place of src/config.js and
 * sets the environment variables the code reads.
 */

const path = require("node:path");
const Module = require("node:module");
const {Timestamp} = require("firebase-admin").firestore;

// ---------------------------------------------------------------------------
// Field values
// ---------------------------------------------------------------------------

class Sentinel {
  constructor(kind, value) {
    this.kind = kind;
    this.value = value;
  }
}

const FieldValue = {
  serverTimestamp: () => new Sentinel("serverTimestamp"),
  increment: (n) => new Sentinel("increment", n),
  delete: () => new Sentinel("delete"),
};

const isPlainObject = (v) =>
  v !== null && typeof v === "object" && !(v instanceof Sentinel) &&
  !(v instanceof Timestamp) && !(v instanceof Date) && !Array.isArray(v) && !Buffer.isBuffer(v);

function clone(v) {
  if (Array.isArray(v)) return v.map(clone);
  if (isPlainObject(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clone(x)]));
  return v; // primitives, Timestamps, Dates and Buffers are not mutated by the code under test
}

/** Resolves a value being written, given the value currently stored there. */
function resolve(value, current) {
  if (value instanceof Sentinel) {
    if (value.kind === "serverTimestamp") return Timestamp.now();
    if (value.kind === "increment") return (typeof current === "number" ? current : 0) + value.value;
  }
  if (isPlainObject(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v instanceof Sentinel && v.kind === "delete") continue;
      out[k] = resolve(v, undefined);
    }
    return out;
  }
  return clone(value);
}

/** set(..., {merge: true}): nested maps are merged key by key. */
function mergeInto(target, data) {
  const out = {...target};
  for (const [k, v] of Object.entries(data)) {
    if (v instanceof Sentinel && v.kind === "delete") {
      delete out[k];
    } else if (isPlainObject(v) && isPlainObject(out[k])) {
      out[k] = mergeInto(out[k], v);
    } else if (isPlainObject(v)) {
      out[k] = mergeInto({}, v);
    } else {
      out[k] = resolve(v, out[k]);
    }
  }
  return out;
}

/** update(...): top-level fields are replaced; "a.b" sets a nested field. */
function applyUpdate(target, data) {
  const out = clone(target);
  for (const [key, v] of Object.entries(data)) {
    const parts = key.split(".");
    let node = out;
    for (const part of parts.slice(0, -1)) {
      if (!isPlainObject(node[part])) node[part] = {};
      node = node[part];
    }
    const last = parts[parts.length - 1];
    if (v instanceof Sentinel && v.kind === "delete") delete node[last];
    else node[last] = resolve(v, node[last]);
  }
  return out;
}

function notFound(docPath) {
  const error = new Error(`5 NOT_FOUND: No document to update: ${docPath}`);
  error.code = 5;
  return error;
}

// ---------------------------------------------------------------------------
// Database
// ---------------------------------------------------------------------------

class FakeFirestore {
  constructor() {
    this.docs = new Map(); // full document path -> data
    this.autoId = 0;
    // Set to a function (docPath) => boolean to make commits touching a
    // matching document fail, e.g. to test what happens when logging fails.
    this.failWritesTo = null;
  }

  collection(name) {
    return new CollectionReference(this, name, null);
  }

  doc(docPath) {
    const parts = docPath.split("/");
    let ref = this.collection(parts[0]).doc(parts[1]);
    for (let i = 2; i < parts.length; i += 2) ref = ref.collection(parts[i]).doc(parts[i + 1]);
    return ref;
  }

  collectionGroup(name) {
    return new Query(this, {group: name});
  }

  async getAll(...refs) {
    return refs.map((ref) => this._snapshot(ref));
  }

  batch() {
    return new WriteBatch(this);
  }

  async runTransaction(fn) {
    const tx = new Transaction(this);
    const result = await fn(tx);
    tx._commit();
    return result;
  }

  // -- test helpers --------------------------------------------------------

  /** Stores a document directly (sentinels are resolved). */
  seed(docPath, data) {
    this.docs.set(docPath, resolve(data, undefined));
  }

  /** The stored data at a path, or undefined. */
  get(docPath) {
    const data = this.docs.get(docPath);
    return data === undefined ? undefined : clone(data);
  }

  /** {path: data} for every document whose path starts with the prefix. */
  dump(prefix = "") {
    return Object.fromEntries([...this.docs.entries()]
        .filter(([p]) => p.startsWith(prefix))
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([p, d]) => [p, clone(d)]));
  }

  reset() {
    this.docs.clear();
    this.failWritesTo = null;
  }

  // -- internals -----------------------------------------------------------

  _snapshot(ref) {
    const data = this.docs.get(ref.path);
    return new DocumentSnapshot(ref, data === undefined ? undefined : clone(data));
  }

  _apply(ops) {
    if (this.failWritesTo && ops.some((op) => this.failWritesTo(op.ref.path))) {
      throw new Error("14 UNAVAILABLE: simulated Firestore outage");
    }
    for (const op of ops) {
      const current = this.docs.get(op.ref.path);
      if (op.type === "delete") {
        this.docs.delete(op.ref.path);
      } else if (op.type === "set") {
        this.docs.set(op.ref.path, op.merge ? mergeInto(current || {}, op.data) : resolve(op.data, undefined));
      } else if (op.type === "update") {
        if (current === undefined) throw notFound(op.ref.path);
        this.docs.set(op.ref.path, applyUpdate(current, op.data));
      }
    }
  }
}

class CollectionReference {
  constructor(db, id, parent) {
    this.firestore = db;
    this.id = id;
    this.parent = parent; // DocumentReference or null
    this.path = parent ? `${parent.path}/${id}` : id;
  }

  doc(id) {
    const docId = id === undefined ? `auto${String(++this.firestore.autoId).padStart(6, "0")}` : String(id);
    if (!docId || docId.includes("/")) throw new Error(`Invalid document ID: "${docId}"`);
    return new DocumentReference(this.firestore, docId, this);
  }

  where(field, op, value) {
    return new Query(this.firestore, {collection: this}).where(field, op, value);
  }

  limit(n) {
    return new Query(this.firestore, {collection: this}).limit(n);
  }

  get() {
    return new Query(this.firestore, {collection: this}).get();
  }

  async listDocuments() {
    const prefix = `${this.path}/`;
    return [...this.firestore.docs.keys()]
        .filter((p) => p.startsWith(prefix) && !p.slice(prefix.length).includes("/"))
        .map((p) => this.doc(p.slice(prefix.length)));
  }
}

class DocumentReference {
  constructor(db, id, parent) {
    this.firestore = db;
    this.id = id;
    this.parent = parent; // CollectionReference
    this.path = `${parent.path}/${id}`;
  }

  collection(name) {
    return new CollectionReference(this.firestore, name, this);
  }

  async get() {
    return this.firestore._snapshot(this);
  }

  async set(data, options = {}) {
    this.firestore._apply([{type: "set", ref: this, data, merge: !!options.merge}]);
  }

  async update(data) {
    this.firestore._apply([{type: "update", ref: this, data}]);
  }

  async delete() {
    this.firestore._apply([{type: "delete", ref: this}]);
  }
}

class DocumentSnapshot {
  constructor(ref, data) {
    this.ref = ref;
    this.id = ref.id;
    this.exists = data !== undefined;
    this._data = data;
  }

  data() {
    return this._data === undefined ? undefined : clone(this._data);
  }

  get(field) {
    return field.split(".").reduce((v, k) => (v == null ? undefined : v[k]), this._data);
  }
}

class Query {
  constructor(db, {collection = null, group = null, filters = [], max = null}) {
    Object.assign(this, {firestore: db, collection, group, filters, max});
  }

  where(field, op, value) {
    if (op !== "==") throw new Error(`fakeFirestore supports only "==" queries, not "${op}"`);
    return new Query(this.firestore, {...this, filters: [...this.filters, {field, value}]});
  }

  limit(n) {
    return new Query(this.firestore, {...this, max: n});
  }

  async get() {
    const db = this.firestore;
    let paths = [...db.docs.keys()].filter((p) => {
      const parts = p.split("/");
      if (this.group) return parts[parts.length - 2] === this.group;
      const prefix = `${this.collection.path}/`;
      return p.startsWith(prefix) && !p.slice(prefix.length).includes("/");
    }).sort();
    paths = paths.filter((p) => this.filters.every(({field, value}) =>
      new DocumentSnapshot({id: "", path: p}, db.docs.get(p)).get(field) === value));
    if (this.max !== null) paths = paths.slice(0, this.max);
    const docs = paths.map((p) => db._snapshot(db.doc(p)));
    return {docs, empty: docs.length === 0, size: docs.length, forEach: (fn) => docs.forEach(fn)};
  }
}

class WriteBatch {
  constructor(db) {
    this.firestore = db;
    this.ops = [];
  }

  set(ref, data, options = {}) {
    this.ops.push({type: "set", ref, data, merge: !!options.merge});
    return this;
  }

  update(ref, data) {
    this.ops.push({type: "update", ref, data});
    return this;
  }

  delete(ref) {
    this.ops.push({type: "delete", ref});
    return this;
  }

  async commit() {
    this.firestore._apply(this.ops);
  }
}

class Transaction extends WriteBatch {
  async get(ref) {
    return this.firestore._snapshot(ref);
  }

  _commit() {
    this.firestore._apply(this.ops);
  }
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

class FakeAuth {
  constructor() {
    this.tokens = new Map(); // ID token -> decoded token
  }

  /** Makes `token` a valid Firebase ID token for the given user. */
  addUser(token, user) {
    this.tokens.set(token, {uid: user.uid, email: user.email || null, name: user.name || null});
  }

  async verifyIdToken(token) {
    if (!this.tokens.has(token)) {
      const error = new Error("Firebase ID token has invalid signature.");
      error.code = "auth/argument-error";
      throw error;
    }
    return {...this.tokens.get(token)};
  }
}

// ---------------------------------------------------------------------------
// Installation
// ---------------------------------------------------------------------------

// Values for the secrets and settings the code reads from process.env.
const TEST_ENV = {
  BRIGHTSPACE_CLIENT_ID: "test-client-id",
  BRIGHTSPACE_SECRET: "test-client-secret",
  BRIGHTSPACE_BASE_URL: "https://brightspace.example.edu",
  BRIGHTSPACE_REDIRECT_URI: "https://api.example.test/brightspace/callback",
  BRIGHTSPACE_SCOPES: "core:*:* enrollment:orgunit:read calendar:*:read",
  TOKEN_ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  GEMINI_API_KEY: "test-gemini-key",
  GEMINI_MODEL: "gemini-test-model",
  APP_URL: "https://app.example.test",
};

let installed = null;

/**
 * Replaces src/config.js with the fakes and sets the test environment.
 * Safe to call more than once; returns the same {db, auth, admin, FieldValue}.
 *
 * @param {{quiet?: boolean}} [options] quiet (default true) silences the
 *   console.error/info/log calls the code under test makes on expected
 *   failures, so test output shows only results. Set DEBUG_TESTS=1 to see them.
 * @return {{db: FakeFirestore, auth: FakeAuth, admin: Object, FieldValue: Object, Timestamp: Function}}
 */
function install({quiet = true} = {}) {
  if (installed) return installed;
  prepareEnv({quiet});

  const db = new FakeFirestore();
  const auth = new FakeAuth();
  const firestore = Object.assign(() => db, {Timestamp, FieldValue});
  const admin = {apps: [{}], initializeApp() {}, firestore, auth: () => auth};

  const configPath = path.resolve(__dirname, "../../src/config.js");
  const stub = new Module(configPath);
  stub.filename = configPath;
  stub.loaded = true;
  stub.exports = {admin, db, FieldValue};
  require.cache[configPath] = stub;

  installed = {db, auth, admin, FieldValue, Timestamp};
  return installed;
}

/**
 * Sets the test secrets and settings in process.env and (unless quiet is
 * false or DEBUG_TESTS is set) silences the app's console output.
 */
function prepareEnv({quiet = true} = {}) {
  Object.assign(process.env, TEST_ENV);
  if (quiet && !process.env.DEBUG_TESTS) {
    for (const method of ["error", "info", "log", "warn"]) console[method] = () => {};
  }
}

module.exports = {install, prepareEnv, FakeFirestore, FakeAuth, FieldValue, Timestamp, TEST_ENV};
