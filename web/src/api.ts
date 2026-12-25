import { AppError } from "./errors";

// Address of the sign-in server. Empty means the page and the server share one address
// (the Cloudflare site). The GitHub Pages build sets this to the Cloudflare address.
declare const __CG_API_BASE__: string | undefined;
const API_BASE = String(typeof __CG_API_BASE__ !== "undefined" ? __CG_API_BASE__ : "").replace(/\/+$/, "");
const TOKEN_KEY = "cg_session_token";

type ErrorBody = { error?: string; code?: string };

export function apiBase(): string {
  return API_BASE;
}

export function apiUrl(path: string): string {
  return API_BASE + path;
}

export function getAuthToken(): string {
  try {
    return localStorage.getItem(TOKEN_KEY) || "";
  } catch {
    return "";
  }
}

export function setAuthToken(token: string): void {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    /* ignore */
  }
}

export function clearAuthToken(): void {
  try {
    localStorage.removeItem(TOKEN_KEY);
  } catch {
    /* ignore */
  }
}

// Fetch a server route. On another address the sign-in token goes in the
// Authorization header, so no cross-site cookie is needed.
export async function apiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers || {});
  const token = getAuthToken();
  if (token && !headers.has("Authorization")) headers.set("Authorization", `Bearer ${token}`);
  return fetch(apiUrl(path), {
    cache: "no-store",
    credentials: API_BASE ? "omit" : "same-origin",
    ...init,
    headers,
  });
}

export function jsonInit(method: string, body: unknown): RequestInit {
  return {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  let res: Response;
  try {
    res = await apiFetch(path, init);
  } catch {
    throw new AppError("NETWORK", "Cannot reach the server. Check your internet connection and try again.", 503);
  }

  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    /* not JSON */
  }

  if (!res.ok) {
    const body = (data || {}) as ErrorBody;
    if (res.status === 401 && body.code === "UNAUTHENTICATED") {
      clearAuthToken();
      window.dispatchEvent(new Event("cg:unauthorized"));
      throw new AppError("UNAUTHENTICATED", body.error || "Your session ended. Sign in again.", 401);
    }
    throw new AppError(body.code || "API", body.error || "The server could not complete the request. Try again.", res.status);
  }

  return data as T;
}

export type SessionUser = { username: string; role: string };

export async function getSessionInfo(): Promise<{ authenticated: boolean; user: SessionUser } | null> {
  try {
    const res = await apiFetch("/api/session");
    if (!res.ok) return null;
    return (await res.json()) as { authenticated: boolean; user: SessionUser };
  } catch {
    throw new AppError("NETWORK", "Cannot reach the server. Check your internet connection and try again.", 503);
  }
}

export async function listUsers(): Promise<
  {
    id: string;
    username: string;
    role: string;
    createdAt: number | null;
    lastLoginAt: number | null;
    lastLoginIp: string | null;
    lastLoginUa: string | null;
    logins: { at: number | null; ip: string | null; ua: string | null }[];
  }[]
> {
  const data = await api<{
    users: {
      id: string;
      username: string;
      role: string;
      createdAt: number | null;
      lastLoginAt: number | null;
      lastLoginIp: string | null;
      lastLoginUa: string | null;
      logins: { at: number | null; ip: string | null; ua: string | null }[];
    }[];
  }>("/api/users");
  return data.users || [];
}

export async function createUser(username: string, password: string, role: string): Promise<void> {
  await api<{ ok: boolean }>("/api/users", jsonInit("POST", { username, password, role }));
}

export async function deleteUser(id: string): Promise<void> {
  await api<{ ok: boolean }>(`/api/users/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export async function loginRequest(username: string, password: string): Promise<void> {
  const data = await api<{ ok: boolean; token?: string }>("/api/login", jsonInit("POST", { username, password }));
  if (data.token) setAuthToken(data.token);
}

export async function registerRequest(username: string, password: string): Promise<void> {
  const data = await api<{ ok: boolean; token?: string }>("/api/register", jsonInit("POST", { username, password }));
  if (data.token) setAuthToken(data.token);
}

export async function logoutRequest(): Promise<void> {
  try {
    await api<{ ok: boolean }>("/api/logout", { method: "POST" });
  } finally {
    clearAuthToken();
  }
}

// Telegram accounts saved for this sign-in account, so every device sees the same accounts.
export type TgAccountPayload = {
  id: string;
  session: string;
  user: { id: string; name: string; username: string | null } | null;
  selectedChatIds: string[];
};

export async function loadTgAccounts(): Promise<TgAccountPayload[]> {
  const data = await api<{ accounts?: TgAccountPayload[] }>("/api/tg");
  return Array.isArray(data.accounts) ? data.accounts : [];
}

export async function saveTgAccounts(accounts: TgAccountPayload[]): Promise<void> {
  await api<{ ok: boolean }>("/api/tg", jsonInit("POST", { accounts }));
}

// Video resume positions saved for this sign-in account, so every device continues
// from the same second. t is seconds, at is when it was saved (ms).
export type PlaybackPosition = { t: number; at: number };

export async function loadPlaybackPositions(): Promise<Record<string, PlaybackPosition>> {
  const data = await api<{ positions?: Record<string, PlaybackPosition> }>("/api/positions");
  return data.positions && typeof data.positions === "object" ? data.positions : {};
}

export async function savePlaybackPositions(positions: Record<string, PlaybackPosition>): Promise<Record<string, PlaybackPosition>> {
  const data = await api<{ positions?: Record<string, PlaybackPosition> }>("/api/positions", jsonInit("POST", { positions }));
  return data.positions && typeof data.positions === "object" ? data.positions : {};
}
