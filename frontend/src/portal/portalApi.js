// Customer portal API client. The customer session is kept apart from the
// admin session (different storage key and a token the admin API refuses).
// It lives in sessionStorage, so it ends when the tab closes.
import { API_BASE } from "../api.js";

const SESSION_KEY = "tradeflowPortalSession";

export class PortalApiError extends Error {
  constructor(message, status = 0, code = null, retryAfter = null) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

export function loadPortalSession() {
  try {
    const session = JSON.parse(sessionStorage.getItem(SESSION_KEY) || "null");
    if (!session || typeof session.token !== "string") return null;
    if (session.expiresAt && new Date(session.expiresAt).getTime() <= Date.now()) {
      sessionStorage.removeItem(SESSION_KEY);
      return null;
    }
    return session;
  } catch {
    return null;
  }
}

export function savePortalSession(session) {
  sessionStorage.setItem(SESSION_KEY, JSON.stringify({ token: session.token, expiresAt: session.expiresAt }));
}

export function clearPortalSession() {
  sessionStorage.removeItem(SESSION_KEY);
}

// Server messages from the portal API are already written for customers.
// Anything else becomes a short, general message.
export async function portalRequest(path, { token, method = "GET", body, raw = false } = {}) {
  if (!API_BASE) throw new PortalApiError("Online ordering isn't available right now. Please try again later.", 0, "NOT_CONNECTED");
  let response;
  try {
    response = await fetch(`${API_BASE}/api/portal${path}`, {
      method,
      headers: {
        "ngrok-skip-browser-warning": "true",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  } catch {
    throw new PortalApiError("We couldn't reach the server. Check your internet connection and try again.", 0, "NETWORK");
  }
  if (raw && response.ok) {
    // Keeps the file name the server chose (for example INV-2026-00012.pdf).
    const blob = await response.blob();
    const match = /filename="([^"]+)"/.exec(response.headers.get("Content-Disposition") || "");
    return Object.assign(blob, { filename: match ? match[1] : null });
  }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message =
      typeof payload.error === "string" && payload.error && (response.status < 500 || payload.code)
        ? payload.error
        : response.status === 503
          ? "Online ordering isn't available right now. Please try again later."
          : "Something went wrong. Please try again.";
    throw new PortalApiError(message, response.status, payload.code || null, Number(response.headers.get("Retry-After")) || null);
  }
  return payload;
}

export const SESSION_EXPIRED = "Your session has expired. Please sign in again.";
