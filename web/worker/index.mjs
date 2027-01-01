// Cloud Gallery Worker: sign-in accounts only, plus the static app files.
// User media, bot tokens, chats and files stay in each user's browser.
// The server keeps account records and sign-in details (time, IP, browser).

const SESSION_COOKIE = "cg_session";
const SESSION_DAYS = 30;

// Pages that may call this API from another address (GitHub Pages).
// Add more with the ALLOWED_ORIGINS environment value (comma-separated).
const DEFAULT_ALLOWED_ORIGINS = ["https://moneshteja.github.io"];

const SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
)`;

const RATE_LIMITS_SQL = `CREATE TABLE IF NOT EXISTS rate_limits (
  key TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  reset_at INTEGER NOT NULL
)`;

// Sent on every response to reduce the risk of script injection and framing.
const SECURITY_HEADERS = {
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; media-src 'self' blob: https:; connect-src 'self' https: wss:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
};

function withSecurityHeaders(response) {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) headers.set(name, value);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/* ------------------------------ errors ------------------------------ */

class HttpError extends Error {
  constructor(status, message, code = "ERROR") {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
  }
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...headers,
    },
  });
}

/* ------------------------------ helpers ------------------------------ */

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function bytesToB64url(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlToBytes(value) {
  const b64 = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

function b64urlEncodeText(text) {
  return bytesToB64url(new TextEncoder().encode(text));
}

function b64urlDecodeText(value) {
  return new TextDecoder().decode(b64urlToBytes(value));
}

async function sha256Bytes(text) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

async function safeEqual(a, b) {
  const [ha, hb] = await Promise.all([sha256Bytes(String(a)), sha256Bytes(String(b))]);
  let diff = 0;
  for (let i = 0; i < ha.length; i += 1) diff |= ha[i] ^ hb[i];
  return diff === 0;
}

async function hmacB64url(text, secret) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text));
  return bytesToB64url(new Uint8Array(sig));
}

async function readJson(request) {
  try {
    const data = await request.json();
    return data && typeof data === "object" ? data : {};
  } catch {
    return {};
  }
}

function redirect(location, status = 302) {
  return new Response(null, { status, headers: { Location: location, "Cache-Control": "no-store" } });
}

/* ------------------------------ origins (CORS) ------------------------------ */

function allowedOrigins(env) {
  const out = new Set(DEFAULT_ALLOWED_ORIGINS);
  const extra = env && env.ALLOWED_ORIGINS ? String(env.ALLOWED_ORIGINS) : "";
  for (const part of extra.split(",")) {
    const clean = part.trim().replace(/\/+$/, "").toLowerCase();
    if (clean) out.add(clean);
  }
  return out;
}

function isAllowedOrigin(request, env) {
  const origin = request.headers.get("Origin");
  if (!origin) return false;
  return allowedOrigins(env).has(origin.replace(/\/+$/, "").toLowerCase());
}

function originAllowed(request, env) {
  const origin = request.headers.get("Origin");
  if (!origin) return true;
  let originHost;
  try {
    originHost = new URL(origin).host.toLowerCase();
  } catch {
    return false;
  }
  // Host, not the full URL: a reverse proxy can end HTTPS before the Worker and change the scheme.
  // Only check X-Forwarded-Host on private hosts (local dev/preview proxies) so untrusted headers
  // cannot bypass the origin check on public deployments.
  let urlHost = "";
  try {
    urlHost = new URL(request.url).host.toLowerCase();
  } catch {
    /* ignore */
  }
  const hostHeaders = [request.headers.get("Host")];
  if (urlHost && isPrivateHost(urlHost)) hostHeaders.push(request.headers.get("X-Forwarded-Host"));
  for (const raw of hostHeaders) {
    if (!raw) continue;
    const host = raw.split(",")[0].trim().toLowerCase();
    if (host && host === originHost) return true;
  }
  if (urlHost === originHost) return true;
  // The local preview proxy sends an HTTP request to a private address and keeps the public
  // *.freebuff.site address only in Origin. The deployed site always matches on host above.
  if (isPrivateHost(urlHost) && /^https:\/\/([a-z0-9-]+\.)*freebuff\.site$/i.test(origin)) return true;
  return isAllowedOrigin(request, env);
}

function isPrivateHost(host) {
  const name = host.split(":")[0].toLowerCase();
  return (
    name === "localhost" ||
    name === "127.0.0.1" ||
    name === "::1" ||
    name === "[::1]" ||
    name.startsWith("10.") ||
    name.startsWith("192.168.") ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(name)
  );
}

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin");
  if (!origin || !isAllowedOrigin(request, env)) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function withCors(response, cors) {
  if (!cors || !cors["Access-Control-Allow-Origin"]) return response;
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(cors)) headers.set(k, v);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/* ------------------------------ auth ------------------------------ */

const USERNAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{2,31}$/;

function usernameProblem(username) {
  if (!USERNAME_RE.test(username)) {
    return "Username must be 3 to 32 characters. Use letters, numbers, dots, dashes or underscores.";
  }
  return null;
}

function passwordProblem(password) {
  if (password.length < 8) return "Password must be at least 8 characters.";
  if (password.length > 200) return "Password must be at most 200 characters.";
  if (!/[a-z]/.test(password) || !/[A-Z]/.test(password) || !/[0-9]/.test(password)) {
    return "Password must include an uppercase letter, a lowercase letter and a number.";
  }
  return null;
}

// Per-IP limit for sign-in and sign-up to stop bots from guessing passwords.
async function checkAuthRateLimit(request, env, name, max, windowMs) {
  const ip =
    request.headers.get("CF-Connecting-IP") ||
    (request.headers.get("X-Forwarded-For") || "").split(",")[0].trim() ||
    "unknown";
  const key = `rl:${name}:${ip}`;
  const now = Date.now();
  await ensureSchema(env);
  const row = await env.DB.prepare("SELECT count, reset_at FROM rate_limits WHERE key = ?").bind(key).first();
  if (!row || Number(row.reset_at) <= now) {
    await env.DB.prepare(
      "INSERT INTO rate_limits (key, count, reset_at) VALUES (?, 1, ?) ON CONFLICT(key) DO UPDATE SET count = 1, reset_at = excluded.reset_at",
    )
      .bind(key, now + windowMs)
      .run();
    return null;
  }
  if (Number(row.count) >= max) {
    const retry = Math.max(1, Math.ceil((Number(row.reset_at) - now) / 1000));
    return json({ error: "Too many attempts. Wait a few minutes and try again.", code: "RATE_LIMITED" }, 429, {
      "Retry-After": String(retry),
    });
  }
  await env.DB.prepare("UPDATE rate_limits SET count = count + 1 WHERE key = ?").bind(key).run();
  return null;
}

function authConfig(env) {
  if (!env.AUTH_CONFIG) throw new HttpError(503, "Login is not set up yet. Try again later.", "AUTH_NOT_CONFIGURED");
  let cfg;
  try {
    cfg = JSON.parse(env.AUTH_CONFIG);
  } catch {
    throw new HttpError(503, "Login is not set up yet. Try again later.", "AUTH_NOT_CONFIGURED");
  }
  if (!cfg || !cfg.username || !cfg.password || !cfg.sessionSecret) {
    throw new HttpError(503, "Login is not set up yet. Try again later.", "AUTH_NOT_CONFIGURED");
  }
  return cfg;
}

function sessionKeyMaterial(cfg) {
  // Changing the password or secret also ends old sessions.
  return `${cfg.sessionSecret}|${cfg.username}|${cfg.password}`;
}

async function signSession(cfg, sub = "owner", role = "owner") {
  const now = Math.floor(Date.now() / 1000);
  const jti = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  const payload = b64urlEncodeText(
    JSON.stringify({ sub, role, jti, iat: now, exp: now + SESSION_DAYS * 24 * 60 * 60 }),
  );
  const sig = await hmacB64url(payload, sessionKeyMaterial(cfg));
  return `${payload}.${sig}`;
}

function readCookie(request, name) {
  const raw = request.headers.get("Cookie") || "";
  for (const part of raw.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return "";
}

function bearerToken(request) {
  const raw = request.headers.get("Authorization") || "";
  const m = /^Bearer\s+(.+)$/i.exec(raw.trim());
  return m ? m[1].trim() : "";
}

function sessionCookie(request, value, maxAgeSeconds) {
  const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
  return `${SESSION_COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure}`;
}

async function loadUsers(env) {
  try {
    await ensureSchema(env);
    const raw = await getSetting(env, "users");
    if (!raw) return [];
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

async function saveUsers(env, users) {
  await setSetting(env, "users", JSON.stringify(users || []));
}

async function hashPassword(password, saltBytes) {
  const salt = saltBytes || crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations: 100000, hash: "SHA-256" },
    key,
    256,
  );
  return { salt: bytesToB64url(salt), hash: bytesToB64url(new Uint8Array(bits)) };
}

async function verifyPassword(password, saltB64, hashB64) {
  try {
    const salt = b64urlToBytes(saltB64);
    const { hash } = await hashPassword(password, salt);
    return await safeEqual(hash, hashB64);
  } catch {
    return false;
  }
}

const REVOKED_TOKENS_KEY = "revoked_tokens";
const MAX_REVOKED_TOKENS = 500;

async function tokenHash(token) {
  return bytesToB64url(await sha256Bytes(String(token)));
}

async function loadRevokedTokens(env) {
  try {
    const raw = await getSetting(env, REVOKED_TOKENS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

async function revokeToken(env, token) {
  if (!token) return;
  try {
    const cfg = authConfig(env);
    const parts = String(token).split(".");
    if (parts.length !== 2 || !parts[0] || !parts[1]) return;
    const expected = await hmacB64url(parts[0], sessionKeyMaterial(cfg));
    if (!(await safeEqual(parts[1], expected))) return;
    const payload = JSON.parse(b64urlDecodeText(parts[0]));
    const now = Math.floor(Date.now() / 1000);
    if (!payload || typeof payload.exp !== "number" || payload.exp <= now) return;
    const h = await tokenHash(token);
    const map = await loadRevokedTokens(env);
    const pruned = {};
    for (const [k, exp] of Object.entries(map)) {
      if (k !== "__proto__" && k !== "constructor" && k !== "prototype" && typeof exp === "number" && exp > now) {
        pruned[k] = exp;
      }
    }
    pruned[h] = payload.exp;
    const keys = Object.keys(pruned);
    if (keys.length > MAX_REVOKED_TOKENS) {
      keys.sort((a, b) => pruned[a] - pruned[b]);
      for (const k of keys.slice(0, keys.length - MAX_REVOKED_TOKENS)) delete pruned[k];
    }
    await setSetting(env, REVOKED_TOKENS_KEY, JSON.stringify(pruned));
  } catch {
    /* logout must still clear the cookie even if revocation storage fails */
  }
}

async function isTokenRevoked(env, token) {
  const map = await loadRevokedTokens(env);
  const h = await tokenHash(token);
  if (!Object.prototype.hasOwnProperty.call(map, h)) return false;
  const exp = map[h];
  const now = Math.floor(Date.now() / 1000);
  return typeof exp === "number" && exp > now;
}

async function sessionFromToken(token, env) {
  if (!token) return null;
  try {
    const cfg = authConfig(env);
    const parts = String(token).split(".");
    if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
    const expected = await hmacB64url(parts[0], sessionKeyMaterial(cfg));
    if (!(await safeEqual(parts[1], expected))) return null;
    const payload = JSON.parse(b64urlDecodeText(parts[0]));
    const now = Math.floor(Date.now() / 1000);
    if (!payload || typeof payload.exp !== "number" || payload.exp <= now) return null;
    if (await isTokenRevoked(env, token)) return null;
    if (payload.sub === "owner" || payload.sub === cfg.username) {
      return { username: cfg.username, role: "owner" };
    }
    const users = await loadUsers(env);
    const u = users.find((x) => x && x.username === payload.sub);
    if (!u) return null;
    return { username: u.username, role: u.role || "user" };
  } catch {
    return null;
  }
}

async function getSession(request, env) {
  // The browser on GitHub Pages sends the token in the Authorization header.
  // The page served by this Worker also works with the HttpOnly cookie.
  const token = bearerToken(request) || readCookie(request, SESSION_COOKIE);
  return sessionFromToken(token, env);
}

/* ------------------------------ sign-in details ------------------------------ */

function clientDetails(request) {
  const ip =
    request.headers.get("CF-Connecting-IP") ||
    (request.headers.get("X-Forwarded-For") || "").split(",")[0].trim() ||
    "";
  const ua = (request.headers.get("User-Agent") || "").slice(0, 300);
  return { ip: ip.slice(0, 80), ua };
}

// Save when and where a user signed in. The owner and admins can see this list.
function recordLogin(user, request) {
  if (!user) return;
  const now = Date.now();
  const { ip, ua } = clientDetails(request);
  user.lastLoginAt = now;
  user.lastLoginIp = ip;
  user.lastLoginUa = ua;
  const log = Array.isArray(user.logins) ? user.logins.filter((x) => x && typeof x.at === "number") : [];
  log.push({ at: now, ip, ua });
  user.logins = log.slice(-20);
}

async function recordLoginFor(env, username, request) {
  try {
    const users = await loadUsers(env);
    const u = users.find((x) => x && String(x.username).toLowerCase() === String(username).toLowerCase());
    if (!u) return;
    recordLogin(u, request);
    await saveUsers(env, users);
  } catch {
    /* sign-in must still work if the log cannot be saved */
  }
}

/* ------------------------------ Telegram account sync ------------------------------ */
// Telegram accounts (login sessions and chosen chats) are kept per sign-in account,
// so every device that signs in with the same account sees the same Telegram accounts.
// The data is encrypted on the server with a key made from the server secret.
const TG_MAX_BYTES = 256 * 1024;

function tgSettingKey(session) {
  return `tg:${String(session.username).toLowerCase()}`;
}

async function syncCryptoKey(env, purpose) {
  const cfg = authConfig(env);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(purpose + "|" + sessionKeyMaterial(cfg)));
  return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

function tgCryptoKey(env) {
  return syncCryptoKey(env, "tg-sync");
}

async function encryptTg(env, data) {
  const key = await tgCryptoKey(env);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(JSON.stringify(data)));
  return `${bytesToB64url(iv)}.${bytesToB64url(new Uint8Array(cipher))}`;
}

async function decryptTg(env, text) {
  try {
    const [ivPart, dataPart] = String(text).split(".");
    if (!ivPart || !dataPart) return null;
    const key = await tgCryptoKey(env);
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64urlToBytes(ivPart) }, key, b64urlToBytes(dataPart));
    return JSON.parse(new TextDecoder().decode(plain));
  } catch {
    return null;
  }
}

function cleanTgAccounts(value) {
  const arr = Array.isArray(value) ? value : [];
  const out = [];
  for (const a of arr) {
    if (!a || typeof a !== "object") continue;
    const id = String(a.id ?? "").slice(0, 80);
    const session = String(a.session ?? "").slice(0, 4000);
    if (!id || !session) continue;
    const user = a.user && typeof a.user === "object"
      ? {
          id: String(a.user.id ?? "").slice(0, 80),
          name: String(a.user.name ?? "").slice(0, 200),
          username: a.user.username ? String(a.user.username).slice(0, 100) : null,
        }
      : null;
    const selectedChatIds = (Array.isArray(a.selectedChatIds) ? a.selectedChatIds : [])
      .slice(0, 5000)
      .map((x) => String(x).slice(0, 200));
    out.push({ id, session, user, selectedChatIds });
    if (out.length >= 50) break;
  }
  return out;
}

async function handleTgLoad(request, env) {
  const session = await getSession(request, env);
  if (!session) return json({ error: "Sign in first.", code: "UNAUTHENTICATED" }, 401);
  const raw = await getSetting(env, tgSettingKey(session));
  if (!raw) return json({ accounts: [], updatedAt: null });
  const data = await decryptTg(env, raw);
  return json({ accounts: cleanTgAccounts(data?.accounts), updatedAt: data?.updatedAt || null });
}

async function handleTgSave(request, env) {
  if (!originAllowed(request, env)) return json({ error: "This request is not allowed.", code: "BAD_ORIGIN" }, 403);
  const session = await getSession(request, env);
  if (!session) return json({ error: "Sign in first.", code: "UNAUTHENTICATED" }, 401);
  const bodyText = await request.text();
  if (bodyText.length > TG_MAX_BYTES) return json({ error: "Too much account data.", code: "TOO_LARGE" }, 413);
  let body = {};
  try {
    body = JSON.parse(bodyText) || {};
  } catch {
    body = {};
  }
  const accounts = cleanTgAccounts(body.accounts);
  // Skip the database write when the saved accounts did not change.
  const raw = await getSetting(env, tgSettingKey(session));
  const prev = raw ? await decryptTg(env, raw) : null;
  if (prev && JSON.stringify(cleanTgAccounts(prev.accounts)) === JSON.stringify(accounts)) {
    return json({ ok: true, updatedAt: prev.updatedAt || Date.now(), count: accounts.length });
  }
  const payload = { accounts, updatedAt: Date.now() };
  await setSetting(env, tgSettingKey(session), await encryptTg(env, payload));
  return json({ ok: true, updatedAt: payload.updatedAt, count: accounts.length });
}

/* ------------------------------ Playback position sync ------------------------------ */
// Video resume positions are kept per sign-in account, so a video opened on another
// device continues from the same second. The data is encrypted on the server.
const POS_PURPOSE = "pos-sync";
const POS_MAX_BYTES = 512 * 1024;
const POS_MAX_ENTRIES = 2000;

function posSettingKey(session) {
  return `pos:${String(session.username).toLowerCase()}`;
}

async function encryptPos(env, data) {
  const key = await syncCryptoKey(env, POS_PURPOSE);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(JSON.stringify(data)));
  return `${bytesToB64url(iv)}.${bytesToB64url(new Uint8Array(cipher))}`;
}

async function decryptPos(env, text) {
  try {
    const [ivPart, dataPart] = String(text).split(".");
    if (!ivPart || !dataPart) return null;
    const key = await syncCryptoKey(env, POS_PURPOSE);
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64urlToBytes(ivPart) }, key, b64urlToBytes(dataPart));
    return JSON.parse(new TextDecoder().decode(plain));
  } catch {
    return null;
  }
}

function cleanPositions(value) {
  const out = {};
  const entries = value && typeof value === "object" && !Array.isArray(value) ? Object.entries(value) : [];
  let n = 0;
  for (const [k, v] of entries) {
    if (!v || typeof v !== "object") continue;
    const t = Number(v.t);
    const at = Number(v.at);
    if (!Number.isFinite(t) || !Number.isFinite(at)) continue;
    const key = String(k).slice(0, 300);
    if (!key || key === "__proto__" || key === "constructor" || key === "prototype") continue;
    out[key] = { t: Math.max(0, Math.floor(t)), at: Math.max(0, Math.floor(at)) };
    if (++n >= POS_MAX_ENTRIES) break;
  }
  return out;
}

function mergePositions(a, b) {
  const out = { ...a };
  for (const [k, v] of Object.entries(b || {})) {
    const cur = out[k];
    if (!cur || v.at >= cur.at) out[k] = v;
  }
  const keys = Object.keys(out);
  if (keys.length > POS_MAX_ENTRIES) {
    keys.sort((x, y) => out[y].at - out[x].at);
    const trimmed = {};
    for (const k of keys.slice(0, POS_MAX_ENTRIES)) trimmed[k] = out[k];
    return trimmed;
  }
  return out;
}

async function handlePosLoad(request, env) {
  const session = await getSession(request, env);
  if (!session) return json({ error: "Sign in first.", code: "UNAUTHENTICATED" }, 401);
  const raw = await getSetting(env, posSettingKey(session));
  if (!raw) return json({ positions: {}, updatedAt: null });
  const data = await decryptPos(env, raw);
  return json({ positions: cleanPositions(data?.positions), updatedAt: data?.updatedAt || null });
}

async function handlePosSave(request, env) {
  if (!originAllowed(request, env)) return json({ error: "This request is not allowed.", code: "BAD_ORIGIN" }, 403);
  const session = await getSession(request, env);
  if (!session) return json({ error: "Sign in first.", code: "UNAUTHENTICATED" }, 401);
  const bodyText = await request.text();
  if (bodyText.length > POS_MAX_BYTES) return json({ error: "Too much playback data.", code: "TOO_LARGE" }, 413);
  let body = {};
  try {
    body = JSON.parse(bodyText) || {};
  } catch {
    body = {};
  }
  const incoming = cleanPositions(body.positions);
  const raw = await getSetting(env, posSettingKey(session));
  const prev = raw ? await decryptPos(env, raw) : null;
  const merged = mergePositions(cleanPositions(prev?.positions), incoming);
  // Skip the database write when nothing changed: an older or repeated position
  // must not cost a row write.
  if (prev && JSON.stringify(cleanPositions(prev.positions)) === JSON.stringify(merged)) {
    return json({ ok: true, updatedAt: prev.updatedAt || Date.now(), count: Object.keys(merged).length, positions: merged });
  }
  const payload = { positions: merged, updatedAt: Date.now() };
  await setSetting(env, posSettingKey(session), await encryptPos(env, payload));
  return json({ ok: true, updatedAt: payload.updatedAt, count: Object.keys(merged).length, positions: merged });
}

/* ------------------------------ API handlers ------------------------------ */

async function handleLogin(request, env) {
  if (!originAllowed(request, env)) return json({ error: "This request is not allowed.", code: "BAD_ORIGIN" }, 403);
  const limited = await checkAuthRateLimit(request, env, "login", 30, 10 * 60 * 1000);
  if (limited) return limited;
  const body = await readJson(request);
  const username = String(body.username ?? "").trim().slice(0, 200);
  const password = String(body.password ?? "").slice(0, 400);
  let cfg;
  try {
    cfg = authConfig(env);
  } catch (e) {
    return json({ error: e.message, code: e.code }, e.status);
  }
  // Owner login (AUTH_CONFIG).
  if ((await safeEqual(username, cfg.username) || await safeEqual(username.toLowerCase(), String(cfg.username).toLowerCase())) && await safeEqual(password, cfg.password)) {
    const token = await signSession(cfg, cfg.username, "owner");
    return json(
      { ok: true, token, user: { username: cfg.username, role: "owner" } },
      200,
      { "Set-Cookie": sessionCookie(request, token, SESSION_DAYS * 24 * 60 * 60) },
    );
  }

  // Created user login.
  await sleep(200);
  const users = await loadUsers(env);
  const lower = username.toLowerCase();
  const u = users.find((x) => x && String(x.username).toLowerCase() === lower);
  if (u && (await verifyPassword(password, u.salt, u.hash))) {
    recordLogin(u, request);
    await saveUsers(env, users);
    const role = u.role || "user";
    const token = await signSession(cfg, u.username, role);
    return json(
      { ok: true, token, user: { username: u.username, role } },
      200,
      { "Set-Cookie": sessionCookie(request, token, SESSION_DAYS * 24 * 60 * 60) },
    );
  }

  await sleep(450);
  return json({ error: "Wrong username or password.", code: "BAD_CREDENTIALS" }, 401);
}

async function handleRegister(request, env) {
  if (!originAllowed(request, env)) return json({ error: "This request is not allowed.", code: "BAD_ORIGIN" }, 403);
  const limited = await checkAuthRateLimit(request, env, "register", 20, 60 * 60 * 1000);
  if (limited) return limited;
  let cfg;
  try {
    cfg = authConfig(env);
  } catch (e) {
    return json({ error: e.message, code: e.code }, e.status);
  }
  const body = await readJson(request);
  const username = String(body.username ?? "").trim();
  const password = String(body.password ?? "");
  const uProblem = usernameProblem(username);
  if (uProblem) return json({ error: uProblem, code: "BAD_INPUT" }, 400);
  const pProblem = passwordProblem(password);
  if (pProblem) return json({ error: pProblem, code: "BAD_INPUT" }, 400);
  const lower = username.toLowerCase();
  if (lower === String(cfg.username).toLowerCase()) {
    return json({ error: "That username is reserved. Choose another one.", code: "BAD_INPUT" }, 400);
  }
  await sleep(200);
  const users = await loadUsers(env);
  if (users.some((u) => u && String(u.username).toLowerCase() === lower)) {
    return json({ error: "That username already exists.", code: "USERNAME_TAKEN" }, 409);
  }
  const { salt, hash } = await hashPassword(password);
  const id = "u_" + crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  const now = Date.now();
  const record = { id, username, salt, hash, role: "user", createdAt: now };
  recordLogin(record, request);
  users.push(record);
  await saveUsers(env, users);
  const token = await signSession(cfg, username, "user");
  return json(
    { ok: true, token, user: { id, username, role: "user", createdAt: now } },
    200,
    { "Set-Cookie": sessionCookie(request, token, SESSION_DAYS * 24 * 60 * 60) },
  );
}

async function handleLogout(request, env) {
  if (!originAllowed(request, env)) return json({ error: "This request is not allowed.", code: "BAD_ORIGIN" }, 403);
  const bearer = bearerToken(request);
  const cookieTok = readCookie(request, SESSION_COOKIE);
  if (bearer) await revokeToken(env, bearer);
  if (cookieTok && cookieTok !== bearer) await revokeToken(env, cookieTok);
  return json({ ok: true }, 200, { "Set-Cookie": sessionCookie(request, "", 0) });
}

function publicUser(u) {
  return {
    id: u.id,
    username: u.username,
    role: u.role || "user",
    createdAt: u.createdAt || null,
    lastLoginAt: u.lastLoginAt || null,
    lastLoginIp: u.lastLoginIp || null,
    lastLoginUa: u.lastLoginUa || null,
    logins: Array.isArray(u.logins)
      ? u.logins.slice(-10).map((x) => ({ at: x.at || null, ip: x.ip || null, ua: x.ua || null }))
      : [],
  };
}

async function handleUsersList(request, env) {
  const session = await getSession(request, env);
  if (!session || (session.role !== "owner" && session.role !== "admin")) {
    return json({ error: "You do not have access to this.", code: "FORBIDDEN" }, 403);
  }
  const users = await loadUsers(env);
  return json({ users: users.map(publicUser) });
}

async function handleUserCreate(request, env) {
  const session = await getSession(request, env);
  if (!session || (session.role !== "owner" && session.role !== "admin")) {
    return json({ error: "You do not have access to this.", code: "FORBIDDEN" }, 403);
  }
  const body = await readJson(request);
  const username = String(body.username ?? "").trim();
  const password = String(body.password ?? "");
  let role = String(body.role ?? "user").trim();
  if (!username || !password) {
    return json({ error: "Username and password are required.", code: "BAD_INPUT" }, 400);
  }
  const uProblem = usernameProblem(username);
  if (uProblem) return json({ error: uProblem, code: "BAD_INPUT" }, 400);
  const pProblem = passwordProblem(password);
  if (pProblem) return json({ error: pProblem, code: "BAD_INPUT" }, 400);
  if (session.role === "owner") {
    if (role !== "admin" && role !== "user") role = "user";
  } else {
    role = "user";
  }
  let cfg;
  try {
    cfg = authConfig(env);
  } catch (e) {
    return json({ error: e.message, code: e.code }, e.status);
  }
  const lower = username.toLowerCase();
  if (lower === String(cfg.username).toLowerCase()) {
    return json({ error: "That username is reserved.", code: "BAD_INPUT" }, 400);
  }
  const users = await loadUsers(env);
  if (users.some((u) => u && String(u.username).toLowerCase() === lower)) {
    return json({ error: "That username already exists.", code: "USERNAME_TAKEN" }, 409);
  }
  const { salt, hash } = await hashPassword(password);
  const id = "u_" + crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  const now = Date.now();
  const record = { id, username, salt, hash, role, createdAt: now };
  users.push(record);
  await saveUsers(env, users);
  return json({ ok: true, user: publicUser(record) });
}

async function handleUserDelete(request, env, path) {
  const session = await getSession(request, env);
  if (!session || (session.role !== "owner" && session.role !== "admin")) {
    return json({ error: "You do not have access to this.", code: "FORBIDDEN" }, 403);
  }
  const id = path.slice("/api/users/".length);
  const users = await loadUsers(env);
  const idx = users.findIndex((u) => u && u.id === id);
  if (idx < 0) {
    return json({ error: "User not found.", code: "NOT_FOUND" }, 404);
  }
  // The owner account lives in AUTH_CONFIG, not in this list, so nobody can delete it.
  // Admins may delete any account in the list except their own.
  const target = users[idx];
  if (target.username === session.username) {
    return json({ error: "You cannot delete your own account.", code: "BAD_INPUT" }, 400);
  }
  users.splice(idx, 1);
  await saveUsers(env, users);
  // Remove the deleted user's synced Telegram accounts and playback positions so
  // a later account registering the same username can never inherit them.
  const delName = String(target.username || "");
  if (delName) {
    await deleteSetting(env, tgSettingKey({ username: delName }));
    await deleteSetting(env, posSettingKey({ username: delName }));
  }
  return json({ ok: true });
}

/* ------------------------------ routing ------------------------------ */

const ASSET_PATHS = new Set([
  "/app.js",
  "/app.css",
  "/favicon.svg",
  "/icon-192.png",
  "/badge-96.png",
  "/manifest.webmanifest",
  "/robots.txt",
  "/sw.js",
]);

async function serveAsset(request, env) {
  if (!env.ASSETS) return new Response("Not found", { status: 404 });
  let res = await env.ASSETS.fetch(request);
  const url = new URL(request.url);
  if (res.status === 404 && request.method === "GET" && !url.pathname.startsWith("/assets/")) {
    const fallback = new URL(url.origin);
    fallback.pathname = "/index.html";
    res = await env.ASSETS.fetch(new Request(fallback.toString(), { method: "GET", headers: request.headers }));
  }
  return res;
}

async function routeApi(request, env, url) {
  const path = url.pathname;
  const method = request.method;

  if (path === "/api/login") {
    if (method !== "POST") return json({ error: "Method not allowed.", code: "METHOD" }, 405);
    return handleLogin(request, env);
  }
  if (path === "/api/register") {
    if (method !== "POST") return json({ error: "Method not allowed.", code: "METHOD" }, 405);
    return handleRegister(request, env);
  }
  if (path === "/api/logout") {
    if (method !== "POST") return json({ error: "Method not allowed.", code: "METHOD" }, 405);
    return handleLogout(request, env);
  }
  if (path === "/api/session") {
    if (method !== "GET") return json({ error: "Method not allowed.", code: "METHOD" }, 405);
    const session = await getSession(request, env);
    if (!session) {
      return json({ error: "Sign in first.", code: "UNAUTHENTICATED" }, 401);
    }
    return json({ authenticated: true, user: { username: session.username, role: session.role } });
  }
  if (path === "/api/tg") {
    if (method === "GET") return handleTgLoad(request, env);
    if (method === "POST") return handleTgSave(request, env);
    return json({ error: "Method not allowed.", code: "METHOD" }, 405);
  }
  if (path === "/api/positions") {
    if (method === "GET") return handlePosLoad(request, env);
    if (method === "POST") return handlePosSave(request, env);
    return json({ error: "Method not allowed.", code: "METHOD" }, 405);
  }

  if (method !== "GET" && method !== "HEAD" && !originAllowed(request, env)) {
    return json({ error: "This request is not allowed.", code: "BAD_ORIGIN" }, 403);
  }

  if (!(await getSession(request, env))) {
    return json({ error: "Your session ended. Sign in again.", code: "UNAUTHENTICATED" }, 401);
  }

  if (path === "/api/users" && method === "GET") return handleUsersList(request, env);
  if (path === "/api/users" && method === "POST") return handleUserCreate(request, env);
  if (path.startsWith("/api/users/") && method === "DELETE") return handleUserDelete(request, env, path);

  return json({ error: "Not found.", code: "NOT_FOUND" }, 404);
}

/* ------------------------------ database ------------------------------ */

let schemaPromise = null;

async function ensureSchema(env) {
  if (!env.DB) throw new HttpError(500, "The database is not set up.", "NO_DATABASE");
  if (!schemaPromise) {
    schemaPromise = env.DB.batch([env.DB.prepare(SCHEMA_SQL), env.DB.prepare(RATE_LIMITS_SQL)]).catch((e) => {
      schemaPromise = null;
      throw e;
    });
  }
  await schemaPromise;
}

async function getSetting(env, key) {
  await ensureSchema(env);
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first();
  return row && row.value !== undefined && row.value !== null ? String(row.value) : null;
}

async function setSetting(env, key, value) {
  await ensureSchema(env);
  await env.DB.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(key, String(value))
    .run();
}

async function deleteSetting(env, key) {
  await ensureSchema(env);
  await env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(key).run();
}

/* ------------------------------ fetch entry ------------------------------ */

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const cors = path.startsWith("/api/") ? corsHeaders(request, env) : {};

    if (path.startsWith("/api/") && request.method === "OPTIONS") {
      return withSecurityHeaders(new Response(null, { status: 204, headers: cors }));
    }

    try {
      if (path.startsWith("/api/")) {
        let res;
        try {
          res = await routeApi(request, env, url);
        } catch (e) {
          if (e instanceof HttpError) res = json({ error: e.message, code: e.code }, e.status);
          else {
            console.error("API error:", e);
            res = json({ error: "The server could not complete the request. Try again.", code: "SERVER_ERROR" }, 500);
          }
        }
        return withSecurityHeaders(withCors(res, cors));
      }

      const authed = await getSession(request, env);
      const isAsset = ASSET_PATHS.has(path) || path.startsWith("/assets/");

      if (isAsset) return withSecurityHeaders(await serveAsset(request, env));

      if (path === "/login") {
        if (authed) return withSecurityHeaders(redirect("/", 302));
        const indexUrl = new URL(url.origin);
        indexUrl.pathname = "/index.html";
        return withSecurityHeaders(
          await serveAsset(new Request(indexUrl.toString(), { method: request.method, headers: request.headers }), env),
        );
      }

      if (!authed) {
        if (request.method === "GET" || request.method === "HEAD") return withSecurityHeaders(redirect("/login", 302));
        return withSecurityHeaders(json({ error: "Sign in first.", code: "UNAUTHENTICATED" }, 401));
      }

      return withSecurityHeaders(await serveAsset(request, env));
    } catch (e) {
      console.error("Request error:", e);
      return withSecurityHeaders(
        new Response("The server could not complete the request. Try again.", {
          status: 500,
          headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
        }),
      );
    }
  },
};
