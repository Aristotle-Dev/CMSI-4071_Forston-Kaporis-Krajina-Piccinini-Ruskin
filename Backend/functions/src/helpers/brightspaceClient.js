/**
 * Brightspace OAuth client — handles communication with Brightspace's
 * OAuth 2.0 endpoints.
 *
 * This module wraps the HTTP calls to Brightspace for:
 *   1. Building the authorization URL (what the user's browser navigates to).
 *   2. Exchanging an authorization code for tokens.
 *   3. Refreshing an expired access token.
 *
 * Brightspace documents no token revocation endpoint. Users remove access
 * on its side under Account Settings (see disconnectHandler).
 *
 * Credentials come from Google Cloud Secret Manager (see ../params.js):
 *   BRIGHTSPACE_CLIENT_ID       — OAuth app client ID (from ITS)
 *   BRIGHTSPACE_SECRET          — OAuth app client secret (from ITS)
 *
 * Non-secret settings come from environment variables, loaded by Firebase
 * from functions/.env.<projectId> (e.g. .env.gather-0):
 *   BRIGHTSPACE_BASE_URL        — site for API calls; must be the one the
 *                                 OAuth app is registered on
 *   BRIGHTSPACE_REDIRECT_URI    — must EXACTLY match the redirect URI
 *                                 registered on the Brightspace OAuth app
 *   BRIGHTSPACE_SCOPES          — space-separated scopes
 *
 * Every HTTP call goes through brightspaceFetch, which writes the audit log.
 */

const {brightspaceFetch} = require("./auditLog");
const {brightspaceClientId, brightspaceClientSecret} = require("../params");

// D2L's OAuth server. These endpoints are not on the school's own site:
// https://docs.valence.desire2learn.com/basic/oauth2.html
const AUTHORIZE_URL = "https://auth.brightspace.com/oauth2/auth";
const TOKEN_URL = "https://auth.brightspace.com/core/connect/token";

// LMU's Brightspace test site, which needs a separate test account.
const TEST_SITE_HOST = "lmutest.brightspace.com";

/**
 * Returns Brightspace OAuth configuration from secrets + environment.
 * Centralised here so every function reads from one place.
 *
 * Must be called at request time (secrets aren't available at load time).
 *
 * @return {Object} Configuration object.
 * @throws {Error} If any required value is missing.
 */
function getConfig() {
  const required = {
    clientId: brightspaceClientId.value(),
    clientSecret: brightspaceClientSecret.value(),
    baseUrl: (process.env.BRIGHTSPACE_BASE_URL || "").replace(/\/+$/, ""),
    redirectUri: process.env.BRIGHTSPACE_REDIRECT_URI,
    scopes: process.env.BRIGHTSPACE_SCOPES || "",
  };

  for (const [key, value] of Object.entries(required)) {
    if (!value) {
      throw new Error(`Missing required configuration for Brightspace OAuth: ${key}`);
    }
  }

  return {
    ...required,
    authorizeUrl: AUTHORIZE_URL,
    tokenUrl: TOKEN_URL,
  };
}

/**
 * Returns the test site's own login page, or null on production.
 *
 * LMU single sign-on uses the person's real LMU account, which doesn't
 * exist on the test site. `noredirect=1` skips it, so they can sign in
 * with a test account before opening the authorize URL.
 *
 * @return {string|null}
 */
function getTestLoginUrl() {
  const {baseUrl} = getConfig();
  return new URL(baseUrl).hostname === TEST_SITE_HOST ?
    `${baseUrl}/d2l/login?noredirect=1` :
    null;
}

/**
 * Builds the full authorization URL that the user's browser should
 * navigate to in order to grant Gather read access.
 *
 * Includes:
 *   - response_type=code  (Authorization Code flow, not implicit)
 *   - client_id
 *   - redirect_uri        (exact match, HTTPS only)
 *   - state               (anti-CSRF, verified on callback)
 *   - scope               (minimum necessary read scopes)
 *   - code_challenge       (PKCE S256)
 *   - code_challenge_method=S256
 *
 * @param {string} state Anti-CSRF state parameter.
 * @param {string} codeChallenge PKCE code challenge (S256).
 * @return {string} The full URL to redirect the user to.
 */
function buildAuthorizeUrl(state, codeChallenge) {
  const config = getConfig();

  const params = new URLSearchParams({
    response_type: "code",
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    state: state,
    scope: config.scopes,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
  });

  return `${config.authorizeUrl}?${params.toString()}`;
}

/**
 * Exchanges an authorization code for access + refresh tokens.
 *
 * This is the second leg of the Authorization Code + PKCE flow.
 * We send:
 *   - The authorization code (received from Brightspace callback)
 *   - The original PKCE code verifier (proves we started the flow)
 *   - Client credentials (server-side only — never exposed to frontend)
 *
 * @param {string} code Authorization code from the callback query string.
 * @param {string} codeVerifier The original PKCE verifier for this flow.
 * @param {string} [uid] Firebase user ID (for audit logging).
 * @return {Promise<{accessToken: string, refreshToken: string, expiresIn: number}>}
 * @throws {Error} If the token exchange fails.
 */
async function exchangeCodeForTokens(code, codeVerifier, uid) {
  const config = getConfig();

  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: code,
    redirect_uri: config.redirectUri,
    code_verifier: codeVerifier,
  });

  const response = await brightspaceFetch(config.tokenUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      // Client credentials sent via HTTP Basic Auth (RFC 6749 §2.3.1)
      "Authorization": "Basic " + Buffer.from(
          `${config.clientId}:${config.clientSecret}`,
      ).toString("base64"),
    },
    body: body.toString(),
  }, {uid, action: "token_exchange"});

  if (!response.ok) {
    const errorBody = await response.text();
    throw new Error(`Token exchange failed (${response.status}): ${errorBody}`);
  }

  const data = await response.json();

  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresIn: data.expires_in,
  };
}

/**
 * Uses a refresh token to obtain a new access token.
 *
 * If the server issues a new refresh token in the response (rotation),
 * both tokens are returned so the caller can store the new refresh token.
 *
 * @param {string} refreshToken Current refresh token (decrypted).
 * @param {string} [uid] Firebase user ID (for audit logging).
 * @return {Promise<{accessToken: string, refreshToken: string | null, expiresIn: number}>}
 * @throws {Error} If the refresh fails (token may have been revoked).
 */
async function refreshAccessToken(refreshToken, uid) {
  const config = getConfig();

  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
  });

  const response = await brightspaceFetch(config.tokenUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "Authorization": "Basic " + Buffer.from(
          `${config.clientId}:${config.clientSecret}`,
      ).toString("base64"),
    },
    body: body.toString(),
  }, {uid, action: "token_refresh"});

  if (!response.ok) {
    const errorBody = await response.text();
    const error = new Error(`Token refresh failed (${response.status}): ${errorBody}`);
    error.status = response.status; // lets callers tell "revoked" from an outage
    throw error;
  }

  const data = await response.json();

  return {
    accessToken: data.access_token,
    // If the server rotated the refresh token, use the new one.
    // Otherwise return null to signal "keep using the existing one."
    refreshToken: data.refresh_token || null,
    expiresIn: data.expires_in,
  };
}

module.exports = {
  getConfig,
  getTestLoginUrl,
  buildAuthorizeUrl,
  exchangeCodeForTokens,
  refreshAccessToken,
};
