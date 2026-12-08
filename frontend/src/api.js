// Local development falls back to the backend on port 5000. A production
// build (for example on Vercel) must set VITE_API_BASE_URL at build time;
// it is never silently pointed at localhost.
const CONFIGURED_BASE = String(import.meta.env.VITE_API_BASE_URL || "").trim().replace(/\/+$/, "");
export const API_BASE = CONFIGURED_BASE || (import.meta.env.DEV ? "http://localhost:5000" : "");
export const API_CONFIGURED = Boolean(API_BASE);

// The signed-in session lives in sessionStorage only, so it ends when the
// tab is closed and is never shared with other tabs or kept on disk.
const SESSION_KEY = "tradeflowSession";
const OLD_TOKEN_KEY = "adminApiToken";

export class ApiError extends Error {
  constructor(message, status = 0, code = null, retryAfter = null) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

export function loadSession() {
  try {
    sessionStorage.removeItem(OLD_TOKEN_KEY);
    const session = JSON.parse(sessionStorage.getItem(SESSION_KEY) || "null");
    if (!session || typeof session.token !== "string") return null;
    if (session.expiresAt && new Date(session.expiresAt).getTime() <= Date.now()) {
      clearSession();
      return null;
    }
    return session;
  } catch {
    return null;
  }
}

export function saveSession(session) {
  sessionStorage.setItem(SESSION_KEY, JSON.stringify({ token: session.token, expiresAt: session.expiresAt, email: session.email }));
}

export function clearSession() {
  sessionStorage.removeItem(SESSION_KEY);
  sessionStorage.removeItem(OLD_TOKEN_KEY);
}

// The token is only ever sent in the Authorization header; it is never logged.
export async function request(path, { token, method = "GET", body, raw = false } = {}) {
  if (!API_BASE) {
    throw new ApiError("This app is not connected to its server yet.", 0, "NOT_CONNECTED");
  }
  let response;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      method,
      headers: {
        // Skips ngrok's browser warning page when the backend is behind a free tunnel.
        "ngrok-skip-browser-warning": "true",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  } catch {
    throw new ApiError("We couldn't reach the server. Check your internet connection and try again.", 0, "NETWORK");
  }
  if (raw && response.ok) return response.blob();
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new ApiError(
      payload.error || "Something went wrong. Please try again.",
      response.status,
      payload.code || null,
      Number(response.headers.get("Retry-After")) || null
    );
  }
  return payload;
}

export function login(email, password) {
  return request("/api/auth/login", { method: "POST", body: { email, password } });
}

export function logout(token) {
  return request("/api/auth/logout", { method: "POST", token, body: {} });
}

export function checkSession(token) {
  return request("/api/admin/session", { token });
}

// Friendly sign-in messages. Server details are never shown on the sign-in page.
export function loginErrorMessage(error) {
  if (error.status === 401) return "The email or password is incorrect.";
  if (error.status === 429) {
    const minutes = error.retryAfter ? Math.max(1, Math.ceil(error.retryAfter / 60)) : null;
    return `Too many sign-in attempts. Please try again${minutes ? ` in ${minutes} minute${minutes === 1 ? "" : "s"}` : " in a few minutes"}.`;
  }
  if (error.status === 503 || error.code === "NOT_CONNECTED") {
    return "Sign-in isn't available right now. Please try again later.";
  }
  if (error.status === 400) return "Enter your email address and password.";
  if (error.code === "NETWORK") return error.message;
  return "We couldn't sign you in. Please try again.";
}

export const SESSION_EXPIRED_MESSAGE = "Your session has expired. Please sign in again.";
