import Database from "better-sqlite3";
import worker from "../../web-dist/worker.mjs";

const sql = new Database(":memory:");
function wrap(text, params = []) {
  return {
    bind(...p) { return wrap(text, p); },
    async run() { sql.prepare(text).run(...params); return { success: true }; },
    async first() { return sql.prepare(text).get(...params) ?? null; },
    async all() { return { results: sql.prepare(text).all(...params) }; },
  };
}
const DB = {
  prepare(text) { return wrap(text); },
  async batch(stmts) { for (const s of stmts) await s.run(); return []; },
};
const env = {
  DB,
  AUTH_CONFIG: JSON.stringify({ username: "testowner", password: "owner-password-1234567890", sessionSecret: "local-test-session-secret-0123456789abcdef" }),
  ASSETS: { fetch: async () => new Response("asset") },
};
const origin = "https://cloud-gallery.test";
let failures = 0;
function check(name, cond, extra = "") {
  if (!cond) failures += 1;
  console.log(`${cond ? "PASS" : "FAIL"} ${name}${cond ? "" : " " + extra}`);
}
async function call(path, { method = "GET", body, cookie, originHeader = origin } = {}) {
  const headers = { Host: "cloud-gallery.test", Origin: originHeader };
  if (cookie) headers.Cookie = cookie;
  if (body) headers["Content-Type"] = "application/json";
  const res = await worker.fetch(new Request("https://cloud-gallery.test" + path, { method, headers, body: body ? JSON.stringify(body) : undefined }), env, {});
  const setCookie = res.headers.get("Set-Cookie");
  let data = null;
  try { data = await res.json(); } catch { /* not json */ }
  return { status: res.status, data, cookie: setCookie ? setCookie.split(";")[0] : null, headers: res.headers };
}

const weak = [
  ["short", "Ab1"],
  ["no upper", "abcdefg1"],
  ["no lower", "ABCDEFG1"],
  ["no number", "Abcdefgh"],
];
for (const [name, pw] of weak) {
  const r = await call("/api/register", { method: "POST", body: { username: "weakuser", password: pw } });
  check(`register rejects ${name}`, r.status === 400, JSON.stringify(r));
}
for (const name of ["ab", "bad name", "-start", "a".repeat(33)]) {
  const r = await call("/api/register", { method: "POST", body: { username: name, password: "StrongPass1" } });
  check(`register rejects username ${JSON.stringify(name)}`, r.status === 400, JSON.stringify(r));
}
{
  const r = await call("/api/register", { method: "POST", body: { username: "TestOwner", password: "StrongPass1" } });
  check("register blocks owner name (case-insensitive)", r.status === 400, JSON.stringify(r));
}
{
  const r = await call("/api/register", { method: "POST", body: { username: "alice", password: "StrongPass1" }, originHeader: "https://evil.test" });
  check("register blocks bad origin", r.status === 403, JSON.stringify(r));
}

const reg = await call("/api/register", { method: "POST", body: { username: "alice", password: "StrongPass1" } });
check("register alice ok", reg.status === 200 && reg.cookie, JSON.stringify(reg));
const aliceCookie = reg.cookie;

{
  const r = await call("/api/register", { method: "POST", body: { username: "ALICE", password: "StrongPass1" } });
  check("duplicate username rejected case-insensitively", r.status === 409, JSON.stringify(r));
}
{
  const r = await call("/api/session", { cookie: aliceCookie });
  check("alice session is user role", r.status === 200 && r.data.user.role === "user" && r.data.user.username === "alice", JSON.stringify(r));
}
{
  const r = await call("/api/users", { cookie: aliceCookie });
  check("normal user cannot list users", r.status === 403, JSON.stringify(r));
}
{
  // The server no longer stores bot tokens, media or accounts. Old data routes must be gone.
  let allGone = true;
  for (const [method, path] of [["GET", "/api/status"], ["GET", "/api/bots"], ["GET", "/api/accounts"], ["GET", "/api/media"], ["POST", "/api/sync"], ["GET", "/api/backup/status"]]) {
    const r = await call(path, { method, cookie: aliceCookie });
    if (r.status !== 404) { allGone = false; console.log("  still there:", method, path, r.status); }
  }
  check("server has no media/bot/account-sync routes", allGone);
}
{
  // GitHub Pages sign-in: token in Authorization header, no cookie.
  const token = reg.data?.token;
  check("register returns a sign-in token", typeof token === "string" && token.length > 20, JSON.stringify(reg.data));
}
{
  const token = reg.data?.token;
  const headers = { Host: "cloud-gallery.test", Origin: "https://moneshteja.github.io", Authorization: `Bearer ${token}` };
  const res = await worker.fetch(new Request("https://cloud-gallery.test/api/session", { headers }), env, {});
  const data = await res.json().catch(() => ({}));
  check("bearer token session works without a cookie", res.status === 200 && data?.user?.username === "alice", JSON.stringify(data));
  check("GitHub Pages origin gets CORS allow header", res.headers.get("Access-Control-Allow-Origin") === "https://moneshteja.github.io", String(res.headers.get("Access-Control-Allow-Origin")));
  check("GitHub Pages CORS does not allow cookies", !res.headers.get("Access-Control-Allow-Credentials"));
}
{
  const res = await worker.fetch(new Request("https://cloud-gallery.test/api/session", { headers: { Host: "cloud-gallery.test", Origin: "https://evil.github.io" } }), env, {});
  check("other github.io pages get no CORS allow header", !res.headers.get("Access-Control-Allow-Origin"));
}
{
  const res = await worker.fetch(new Request("https://cloud-gallery.test/api/login", { method: "OPTIONS", headers: { Host: "cloud-gallery.test", Origin: "https://moneshteja.github.io", "Access-Control-Request-Method": "POST" } }), env, {});
  check("CORS preflight answers 204", res.status === 204 && res.headers.get("Access-Control-Allow-Headers")?.includes("Authorization"), `${res.status} ${res.headers.get("Access-Control-Allow-Headers")}`);
}
{
  const r = await call("/api/register", { method: "POST", body: { username: "bob", password: "StrongPass2" } });
  check("register bob ok", r.status === 200, JSON.stringify(r));
}

const ownerLogin = await call("/api/login", { method: "POST", body: { username: "testowner", password: "owner-password-1234567890" } });
check("owner login ok", ownerLogin.status === 200, JSON.stringify(ownerLogin));
const ownerCookie = ownerLogin.cookie;
{
  const r = await call("/api/users", { cookie: ownerCookie });
  const names = (r.data?.users || []).map((u) => u.username);
  check("owner sees all created users", r.status === 200 && names.join(",") === "alice,bob", JSON.stringify(r));
}
{
  const r = await call("/api/users", { method: "POST", body: { username: "carol", password: "weak" }, cookie: ownerCookie });
  check("owner create enforces password policy", r.status === 400, JSON.stringify(r));
}

let bobId, aliceId;
{
  const r = await call("/api/users", { cookie: ownerCookie });
  aliceId = r.data.users.find((u) => u.username === "alice").id;
  bobId = r.data.users.find((u) => u.username === "bob").id;
}

for (const [name, pw] of [["admin1", "AdminPass1"], ["admin2", "AdminPass2"]]) {
  const r = await call("/api/users", { method: "POST", body: { username: name, password: pw, role: "admin" }, cookie: ownerCookie });
  check(`owner creates ${name}`, r.status === 200 && r.data.user.role === "admin", JSON.stringify(r));
}

const admin1Login = await call("/api/login", { method: "POST", body: { username: "Admin1", password: "AdminPass1" } });
check("admin login works case-insensitively", admin1Login.status === 200 && admin1Login.cookie, JSON.stringify(admin1Login));
const adminCookie = admin1Login.cookie;
{
  const r = await call("/api/session", { cookie: adminCookie });
  check("admin session role", r.data?.user?.role === "admin", JSON.stringify(r));
}
let admin2Id;
{
  const r = await call("/api/users", { cookie: adminCookie });
  const names = (r.data?.users || []).map((u) => u.username).sort();
  check("admin sees all connected accounts", r.status === 200 && names.join(",") === "admin1,admin2,alice,bob", JSON.stringify(r));
  admin2Id = r.data.users.find((u) => u.username === "admin2").id;
}
{
  const r = await call(`/api/users/${aliceId}`, { method: "DELETE", cookie: adminCookie });
  check("admin removes a normal user", r.status === 200, JSON.stringify(r));
}
{
  const r = await call(`/api/users/${admin2Id}`, { method: "DELETE", cookie: adminCookie });
  check("admin removes another admin", r.status === 200, JSON.stringify(r));
}
{
  const r = await call("/api/users", { cookie: adminCookie });
  const admin1 = r.data.users.find((u) => u.username === "admin1");
  const r2 = await call(`/api/users/${admin1.id}`, { method: "DELETE", cookie: adminCookie });
  check("admin cannot remove self", r2.status === 400, JSON.stringify(r2));
}
{
  const r = await call("/api/users", { cookie: aliceCookie });
  check("deleted user session is rejected", r.status === 401, JSON.stringify(r));
}
{
  const r = await call("/api/users", { method: "POST", body: { username: "dave", password: "StrongPass3", role: "admin" }, cookie: adminCookie });
  check("admin-created user is forced to normal role", r.status === 200 && r.data.user.role === "user", JSON.stringify(r));
}
{
  const r = await call("/api/users", { cookie: ownerCookie });
  const names = (r.data?.users || []).map((u) => u.username).sort();
  check("owner sees final list", names.join(",") === "admin1,bob,dave", JSON.stringify(r));
}

// Sign-in details are recorded for the owner/admin list.
{
  const r = await call("/api/login", { method: "POST", body: { username: "bob", password: "StrongPass2" } });
  check("bob can sign in again", r.status === 200, JSON.stringify(r));
  const list = await call("/api/users", { cookie: ownerCookie });
  const bob = (list.data?.users || []).find((u) => u.username === "bob");
  check("user list shows last sign-in time", !!bob && typeof bob.lastLoginAt === "number", JSON.stringify(bob));
  check("user list shows sign-in log entries", !!bob && Array.isArray(bob.logins) && bob.logins.length >= 1, JSON.stringify(bob));
  check("user list hides password hash and salt", !!bob && bob.hash === undefined && bob.salt === undefined, JSON.stringify(bob));
}
{
  const r = await call("/api/users");
  check("user list needs sign-in", r.status === 401, JSON.stringify(r));
}
{
  const r = await call("/api/users", { cookie: ownerCookie });
  check("owner account is not in the deletable list", !(r.data?.users || []).some((u) => String(u.username).toLowerCase() === "testowner"));
}
const rawUsers = sql.prepare("SELECT value FROM settings WHERE key = 'users'").get();
check("users list is stored once (not per user)", !!rawUsers && !sql.prepare("SELECT 1 FROM settings WHERE key LIKE 'u:%:users'").get());

console.log(failures ? `${failures} FAILED` : "ALL PASSED");
process.exit(failures ? 1 : 0);
