#!/usr/bin/env python3
"""One-time source fix: sync video resume positions across devices.

Patches web/worker/index.mjs (route /api/positions) and
web/src/components/Viewer.tsx (use the shared positions module).

Safe to run more than once. Each change is checked: the old text must be present
exactly once, or the new text must already be there. Any other state is an error.
"""
from pathlib import Path
import sys

root = Path(__file__).resolve().parents[1]
changed = False


def apply(text, old, new):
    global changed
    if new in text:
        return text  # already applied
    count = text.count(old)
    if count != 1:
        print(f"ERROR: expected the old text once, found {count}: {old.splitlines()[0][:70]!r}", file=sys.stderr)
        sys.exit(1)
    changed = True
    return text.replace(old, new, 1)


# ------------------------------ worker ------------------------------
worker_path = root / "worker" / "index.mjs"
worker = worker_path.read_text(encoding="utf-8")

worker = apply(
    worker,
    '''async function tgCryptoKey(env) {
  const cfg = authConfig(env);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("tg-sync|" + sessionKeyMaterial(cfg)));
  return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}''',
    '''async function syncCryptoKey(env, purpose) {
  const cfg = authConfig(env);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(purpose + "|" + sessionKeyMaterial(cfg)));
  return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

function tgCryptoKey(env) {
  return syncCryptoKey(env, "tg-sync");
}''',
)

POSITIONS_BLOCK = '''/* ------------------------------ Playback position sync ------------------------------ */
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
  const payload = { positions: merged, updatedAt: Date.now() };
  await setSetting(env, posSettingKey(session), await encryptPos(env, payload));
  return json({ ok: true, updatedAt: payload.updatedAt, count: Object.keys(merged).length, positions: merged });
}

'''

worker = apply(
    worker,
    "/* ------------------------------ API handlers ------------------------------ */",
    POSITIONS_BLOCK + "/* ------------------------------ API handlers ------------------------------ */",
)

worker = apply(
    worker,
    '''  if (path === "/api/tg") {
    if (method === "GET") return handleTgLoad(request, env);
    if (method === "POST") return handleTgSave(request, env);
    return json({ error: "Method not allowed.", code: "METHOD" }, 405);
  }
''',
    '''  if (path === "/api/tg") {
    if (method === "GET") return handleTgLoad(request, env);
    if (method === "POST") return handleTgSave(request, env);
    return json({ error: "Method not allowed.", code: "METHOD" }, 405);
  }
  if (path === "/api/positions") {
    if (method === "GET") return handlePosLoad(request, env);
    if (method === "POST") return handlePosSave(request, env);
    return json({ error: "Method not allowed.", code: "METHOD" }, 405);
  }
''',
)

# ------------------------------ Viewer ------------------------------
viewer_path = root / "src" / "components" / "Viewer.tsx"
viewer = viewer_path.read_text(encoding="utf-8")

viewer = apply(
    viewer,
    '''import { setStreamPlaybackTime } from "../account";
import { backend } from "../backend";''',
    '''import { setStreamPlaybackTime } from "../account";
import { backend } from "../backend";
import { loadVideoPosition, saveVideoPosition } from "../positions";''',
)

# This removal keeps a line that is already there, so check the removed text itself.
OLD_POSITION_CONSTS = '''// Remember where each video was left, so opening it again continues from there.
const POSITIONS_KEY = "cg_tg_positions";
const RESUME_MIN_SECONDS = 3;
const RESUME_END_GUARD_SECONDS = 5;
const MAX_VOLUME = 4;'''
if OLD_POSITION_CONSTS in viewer:
    viewer = viewer.replace(OLD_POSITION_CONSTS, "const MAX_VOLUME = 4;", 1)
    changed = True
elif 'const POSITIONS_KEY = "cg_tg_positions";' in viewer:
    print("ERROR: could not remove the old position constants", file=sys.stderr)
    sys.exit(1)

viewer = apply(
    viewer,
    '''function readPositions(): Record<string, number> {
  try {
    const raw = localStorage.getItem(POSITIONS_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}
function loadPosition(item: MediaItem): number {
  const saved = Number(readPositions()[positionKey(item)] || 0);
  if (!Number.isFinite(saved) || saved < RESUME_MIN_SECONDS) return 0;
  // Near the end means the video was watched: start again from the beginning.
  if (item.duration && saved >= item.duration - RESUME_END_GUARD_SECONDS) return 0;
  return saved;
}''',
    '''// Where each video was left is kept in this browser and synced to the sign-in account.
function loadPosition(item: MediaItem): number {
  return loadVideoPosition(positionKey(item), item.duration);
}''',
)

viewer = apply(
    viewer,
    '''function savePosition(item: MediaItem, seconds: number | null): void {
  try {
    const map = readPositions();
    const key = positionKey(item);
    if (seconds === null || !Number.isFinite(seconds) || seconds < 1) {
      delete map[key];
    } else {
      map[key] = Math.floor(seconds);
      const keys = Object.keys(map);
      // Keep the list small: drop the oldest entries first.
      for (let i = 0; i < keys.length - 300; i++) delete map[keys[i]];
    }
    localStorage.setItem(POSITIONS_KEY, JSON.stringify(map));
  } catch {
    /* ignore */
  }
}''',
    '''function savePosition(item: MediaItem, seconds: number | null): void {
  saveVideoPosition(positionKey(item), seconds);
}''',
)

if changed:
    worker_path.write_text(worker, encoding="utf-8")
    viewer_path.write_text(viewer, encoding="utf-8")
print("changed:", changed)
