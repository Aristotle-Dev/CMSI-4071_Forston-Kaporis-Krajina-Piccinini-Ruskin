/**
 * Brightspace token storage — Firestore operations for OAuth tokens.
 *
 * This module handles three things:
 *   1. Storing the PKCE state during the OAuth flow (temporary).
 *   2. Storing encrypted refresh tokens after successful auth.
 *   3. Clearing everything when a user disconnects.
 *
 * Data layout in Firestore:
 *
 *   users/{uid}
 *     ├── brightspaceAuth/tokens     (document — token data)
 *     │     ├── encryptedRefreshToken   "iv:tag:ciphertext"
 *     │     ├── encryptedAccessToken    "iv:tag:ciphertext" (short-lived cache)
 *     │     ├── accessTokenExpiresAt    epoch ms
 *     │     ├── refreshLock             {id, expiresAt} while a refresh runs
 *     │     ├── connectedAt             Timestamp
 *     │     └── updatedAt               Timestamp
 *     │
 *     └── brightspaceAuth/pending    (document — temporary PKCE state)
 *           ├── codeVerifier            plaintext verifier (server-side only)
 *           ├── state                   random anti-CSRF token
 *           └── createdAt               Timestamp (for TTL cleanup)
 *
 * Why a separate "pending" doc?
 *   Cloud Functions are stateless — we can't hold the PKCE verifier in
 *   memory between the /start and /callback requests.  Storing it in
 *   Firestore (scoped to the user's UID) lets us retrieve it when the
 *   callback arrives.  It's deleted immediately after use.
 */

const crypto = require("crypto");
const {db, FieldValue} = require("../config.js");
const {encrypt, decrypt} = require("./crypto");

// Stop using a cached access token this long before it expires.
const EXPIRY_MARGIN_MS = 2 * 60 * 1000;

// A refresh lock older than this is treated as abandoned (e.g. a crash).
const REFRESH_LOCK_MS = 30 * 1000;

function tokensRef(uid) {
  return db.collection("users").doc(uid).collection("brightspaceAuth").doc("tokens");
}

// ---------------------------------------------------------------------------
// Pending OAuth state (short-lived, used during the auth flow)
// ---------------------------------------------------------------------------

/**
 * Saves the PKCE verifier and state token so the callback handler can
 * retrieve them later.
 *
 * @param {string} uid Firebase user ID.
 * @param {string} codeVerifier PKCE code verifier (plaintext).
 * @param {string} state Random state parameter.
 * @return {Promise<void>}
 */
async function savePendingAuth(uid, codeVerifier, state) {
  const ref = db.collection("users").doc(uid).collection("brightspaceAuth").doc("pending");
  await ref.set({
    codeVerifier,
    state,
    createdAt: FieldValue.serverTimestamp(),
  });
}

/**
 * Retrieves and deletes the pending auth data in one step.
 *
 * "Retrieve-then-delete" ensures a verifier can never be reused
 * (one-time use, as required by PKCE).
 *
 * @param {string} uid Firebase user ID.
 * @return {Promise<{codeVerifier: string, state: string} | null>}
 */
async function consumePendingAuth(uid) {
  const ref = db.collection("users").doc(uid).collection("brightspaceAuth").doc("pending");
  const doc = await ref.get();

  if (!doc.exists) {
    return null;
  }

  const data = doc.data();
  // Delete immediately — single-use
  await ref.delete();
  return data;
}

// ---------------------------------------------------------------------------
// Long-lived token storage (encrypted refresh token)
// ---------------------------------------------------------------------------

/**
 * Stores an encrypted refresh token after a successful token exchange.
 *
 * This replaces the whole document, so reconnecting also clears any
 * cached access token and refresh lock from the previous connection.
 *
 * @param {string} uid Firebase user ID.
 * @param {string} refreshToken Plaintext refresh token from Brightspace.
 * @return {Promise<void>}
 */
async function saveTokens(uid, refreshToken) {
  const ref = db.collection("users").doc(uid).collection("brightspaceAuth").doc("tokens");
  await ref.set({
    encryptedRefreshToken: encrypt(refreshToken),
    connectedAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  });
}

/**
 * Returns the cached access token, or claims the right to refresh it.
 *
 * Refresh tokens are single-use, so two requests must never refresh at the
 * same time. The check and the lock happen in one transaction, which also
 * holds across separate Cloud Functions instances.
 *
 * @param {string} uid Firebase user ID.
 * @return {Promise<Object>} One of:
 *   {state: "disconnected"}
 *   {state: "cached", accessToken}
 *   {state: "busy"}     another request is refreshing; try again shortly
 *   {state: "claimed", claim, refreshToken}  caller must refresh, then call
 *     saveRefreshedTokens or releaseRefreshClaim
 */
async function getAccessTokenOrClaim(uid) {
  const ref = tokensRef(uid);
  const lockId = crypto.randomUUID();

  const result = await db.runTransaction(async (tx) => {
    const data = (await tx.get(ref)).data();
    if (!data?.encryptedRefreshToken) return {state: "disconnected"};

    const now = Date.now();
    if (data.encryptedAccessToken && data.accessTokenExpiresAt - EXPIRY_MARGIN_MS > now) {
      return {state: "cached", encrypted: data.encryptedAccessToken};
    }
    if (data.refreshLock && data.refreshLock.expiresAt > now) return {state: "busy"};

    tx.update(ref, {refreshLock: {id: lockId, expiresAt: now + REFRESH_LOCK_MS}});
    return {state: "claimed", encrypted: data.encryptedRefreshToken};
  });

  if (result.state === "cached") {
    return {state: "cached", accessToken: decrypt(result.encrypted)};
  }
  if (result.state === "claimed") {
    return {
      state: "claimed",
      claim: {lockId, encryptedRefreshToken: result.encrypted},
      refreshToken: decrypt(result.encrypted),
    };
  }
  return result;
}

/**
 * Saves the result of a claimed refresh: the rotated refresh token (if the
 * server sent one) and the new access token.
 *
 * Nothing is saved if the stored refresh token is no longer the one we
 * used, i.e. the user disconnected or reconnected in the meantime.
 *
 * @param {string} uid Firebase user ID.
 * @param {Object} claim From getAccessTokenOrClaim.
 * @param {{accessToken: string, refreshToken: string|null, expiresIn: number}} tokens
 * @return {Promise<boolean>} Whether the tokens were saved.
 */
async function saveRefreshedTokens(uid, claim, tokens) {
  const ref = tokensRef(uid);
  const update = {
    encryptedAccessToken: encrypt(tokens.accessToken),
    accessTokenExpiresAt: Date.now() + (Number(tokens.expiresIn) || 0) * 1000,
    refreshLock: null,
    updatedAt: FieldValue.serverTimestamp(),
  };
  if (tokens.refreshToken) update.encryptedRefreshToken = encrypt(tokens.refreshToken);

  return db.runTransaction(async (tx) => {
    const data = (await tx.get(ref)).data();
    if (data?.encryptedRefreshToken !== claim.encryptedRefreshToken) return false;
    tx.update(ref, update);
    return true;
  });
}

/**
 * Releases a refresh claim after a failed refresh, if we still hold it.
 *
 * @param {string} uid Firebase user ID.
 * @param {Object} claim From getAccessTokenOrClaim.
 * @return {Promise<void>}
 */
async function releaseRefreshClaim(uid, claim) {
  const ref = tokensRef(uid);
  await db.runTransaction(async (tx) => {
    const data = (await tx.get(ref)).data();
    if (data?.refreshLock?.id === claim.lockId) tx.update(ref, {refreshLock: null});
  });
}

/**
 * Drops a cached access token that Brightspace rejected, so the next
 * request refreshes. Does nothing if a different token is cached by now.
 *
 * @param {string} uid Firebase user ID.
 * @param {string} accessToken The rejected access token.
 * @return {Promise<void>}
 */
async function discardAccessToken(uid, accessToken) {
  const ref = tokensRef(uid);
  await db.runTransaction(async (tx) => {
    const data = (await tx.get(ref)).data();
    if (data?.encryptedAccessToken && decrypt(data.encryptedAccessToken) === accessToken) {
      tx.update(ref, {encryptedAccessToken: null, accessTokenExpiresAt: null});
    }
  });
}

/**
 * Retrieves and decrypts the stored refresh token.
 *
 * @param {string} uid Firebase user ID.
 * @return {Promise<string | null>} Plaintext refresh token, or null if
 *   the user hasn't connected Brightspace.
 */
async function getRefreshToken(uid) {
  const ref = db.collection("users").doc(uid).collection("brightspaceAuth").doc("tokens");
  const doc = await ref.get();

  if (!doc.exists || !doc.data().encryptedRefreshToken) {
    return null;
  }

  return decrypt(doc.data().encryptedRefreshToken);
}

/**
 * Checks whether a user has an active Brightspace connection.
 *
 * @param {string} uid Firebase user ID.
 * @return {Promise<boolean>}
 */
async function isConnected(uid) {
  const ref = db.collection("users").doc(uid).collection("brightspaceAuth").doc("tokens");
  const doc = await ref.get();
  return doc.exists && !!doc.data().encryptedRefreshToken;
}

// ---------------------------------------------------------------------------
// Disconnection — full cleanup
// ---------------------------------------------------------------------------

/**
 * Removes all Brightspace auth data for a user.
 *
 * Called when:
 *   - The user clicks "Disconnect Brightspace" in the app (point 2/4).
 *   - The user deletes their Gather account entirely.
 *   - ITS revokes the app's access (point 7).
 *
 * This deletes:
 *   - Encrypted tokens
 *   - Any pending auth state
 *
 * Note: Caller should also delete Brightspace-sourced assignments
 * from the user's assignments subcollection.
 *
 * @param {string} uid Firebase user ID.
 * @return {Promise<void>}
 */
async function clearBrightspaceData(uid) {
  const authCollection = db.collection("users").doc(uid).collection("brightspaceAuth");

  // Delete both docs in the subcollection
  const snapshot = await authCollection.listDocuments();
  const batch = db.batch();
  for (const docRef of snapshot) {
    batch.delete(docRef);
  }
  await batch.commit();
}

module.exports = {
  savePendingAuth,
  consumePendingAuth,
  saveTokens,
  getAccessTokenOrClaim,
  saveRefreshedTokens,
  releaseRefreshClaim,
  discardAccessToken,
  getRefreshToken,
  isConnected,
  clearBrightspaceData,
};
