const API_BASE = import.meta.env.VITE_API_BASE_URL || "http://localhost:5000";
export const TOKEN_KEY = "adminApiToken";

export class ApiError extends Error {
  constructor(message, status = 0, code = null) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// The token is only ever sent in the Authorization header; it is never logged.
export async function request(path, { token, method = "GET", body, raw = false } = {}) {
  let response;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      method,
      headers: {
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  } catch {
    throw new ApiError(
      `Cannot reach the backend at ${API_BASE}. Check that it is running and that FRONTEND_ORIGIN allows this page.`
    );
  }
  if (raw && response.ok) return response.blob();
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new ApiError(
      payload.error || `Request failed with HTTP ${response.status}.`,
      response.status,
      payload.code || null
    );
  }
  return payload;
}

// Validates a token against a protected endpoint without storing anything.
export function checkToken(token) {
  return request("/api/admin/session", { token });
}

export function loginErrorMessage(error) {
  if (error.status === 401) return "That admin token is not valid. Check it and try again.";
  if (error.status === 503) {
    return "Admin authentication is not configured on the server. Set ADMIN_API_TOKEN in backend/.env and restart the backend.";
  }
  return error.message;
}
