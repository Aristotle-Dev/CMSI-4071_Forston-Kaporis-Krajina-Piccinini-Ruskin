import { auth } from "./firebase";

export class ApiError extends Error {
  constructor(message, { status, reconnect = false }) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    // True when the user needs to sign in to Brightspace again.
    this.reconnect = reconnect;
  }
}

/**
 * Calls the Gather backend as the signed-in user. In development, Vite
 * forwards /api to the Cloud Function (see vite.config.js).
 *
 * body is sent as JSON, except a Blob/File, which is sent as-is with its
 * own type (used to upload PDFs).
 */
export async function api(method, path, body) {
  const user = auth.currentUser;
  if (!user) throw new ApiError("Please sign in again.", { status: 401 });

  const headers = { Authorization: `Bearer ${await user.getIdToken()}` };
  const raw = body instanceof Blob;
  if (body) {
    headers["Content-Type"] = raw
      ? body.type || "application/octet-stream"
      : "application/json";
  }

  let response;
  try {
    response = await fetch(`/api${path}`, {
      method,
      headers,
      body: raw ? body : body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError("Couldn't reach Gather. Check your connection.", {
      status: 0,
    });
  }

  const data = await response.json().catch(() => null);
  if (!response.ok || !data) {
    throw new ApiError(
      data?.error || "Something went wrong. Please try again.",
      { status: response.status, reconnect: data?.reconnect === true }
    );
  }
  return data;
}
