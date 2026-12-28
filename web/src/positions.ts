import { getAuthToken, loadPlaybackPositions, savePlaybackPositions, type PlaybackPosition } from "./api";

// Where each video was left, in seconds. The list is kept in this browser and, while a
// site account is signed in, also on the server for that account only.
const POSITIONS_KEY = "cg_tg_positions";
const RESUME_MIN_SECONDS = 3;
const RESUME_END_GUARD_SECONDS = 5;
const MAX_LOCAL_ENTRIES = 500;

type PositionMap = Record<string, PlaybackPosition>;

let serverSyncActive = false;
let pushTimer: ReturnType<typeof setTimeout> | null = null;
let pushRunning = false;
let pushAgain = false;
const pending: PositionMap = {};

function readLocal(): PositionMap {
  const out: PositionMap = {};
  try {
    const raw = localStorage.getItem(POSITIONS_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return out;
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "number") {
        // Old format: a plain number of seconds.
        if (Number.isFinite(v) && v >= 0) out[k] = { t: Math.floor(v), at: 0 };
      } else if (v && typeof v === "object") {
        const e = v as Partial<PlaybackPosition>;
        const t = Number(e.t);
        const at = Number(e.at);
        if (Number.isFinite(t) && Number.isFinite(at)) out[k] = { t: Math.max(0, Math.floor(t)), at: Math.max(0, Math.floor(at)) };
      }
    }
  } catch {
    /* ignore */
  }
  return out;
}

function writeLocal(map: PositionMap): void {
  try {
    const keys = Object.keys(map);
    // Keep the list small: drop the oldest entries first.
    if (keys.length > MAX_LOCAL_ENTRIES) {
      keys.sort((a, b) => map[b].at - map[a].at);
      for (const k of keys.slice(MAX_LOCAL_ENTRIES)) delete map[k];
    }
    localStorage.setItem(POSITIONS_KEY, JSON.stringify(map));
  } catch {
    /* ignore */
  }
}

export function loadVideoPosition(key: string, duration?: number | null): number {
  const saved = readLocal()[key]?.t || 0;
  if (!Number.isFinite(saved) || saved < RESUME_MIN_SECONDS) return 0;
  // Near the end means the video was watched: start again from the beginning.
  if (duration && saved >= duration - RESUME_END_GUARD_SECONDS) return 0;
  return saved;
}

export function saveVideoPosition(key: string, seconds: number | null): void {
  const map = readLocal();
  if (seconds === null || !Number.isFinite(seconds) || seconds < 1) {
    map[key] = { t: 0, at: Date.now() };
  } else {
    map[key] = { t: Math.floor(seconds), at: Date.now() };
  }
  writeLocal(map);
  pending[key] = map[key];
  schedulePush();
}

export function clearLocalPositions(): void {
  serverSyncActive = false;
  if (pushTimer !== null) {
    clearTimeout(pushTimer);
    pushTimer = null;
  }
  for (const k of Object.keys(pending)) delete pending[k];
  try {
    localStorage.removeItem(POSITIONS_KEY);
  } catch {
    /* ignore */
  }
}

function schedulePush(delay = 15000): void {
  if (!serverSyncActive || !getAuthToken()) return;
  // Do not move the timer on every save: a playing video saves about once a second.
  // Send the saved positions at most every 15 seconds, so the server gets few writes.
  // A newer local position is kept and sent later if the page closes first.
  if (pushTimer !== null) return;
  pushTimer = setTimeout(() => {
    pushTimer = null;
    void pushPositions();
  }, delay);
}

function mergeFromServer(remote: PositionMap, seedLocalOnly: boolean): void {
  const local = readLocal();
  let localChanged = false;
  for (const [k, r] of Object.entries(remote)) {
    if (!r || !Number.isFinite(r.t) || !Number.isFinite(r.at)) continue;
    const l = local[k];
    if (!l || r.at >= l.at) {
      if (!l || l.t !== r.t || l.at !== r.at) {
        local[k] = { t: r.t, at: r.at };
        localChanged = true;
      }
    } else if (!pending[k]) {
      // This browser has a newer position: send it to the server.
      pending[k] = l;
    }
  }
  if (seedLocalOnly) {
    for (const [k, l] of Object.entries(local)) {
      if (!(k in remote) && !pending[k]) pending[k] = l;
    }
  }
  if (localChanged) writeLocal(local);
}

async function pushPositions(): Promise<void> {
  if (!serverSyncActive || !getAuthToken()) return;
  if (pushRunning) {
    pushAgain = true;
    return;
  }
  pushRunning = true;
  let batch: PositionMap = {};
  try {
    for (const k of Object.keys(pending)) {
      batch[k] = pending[k];
      delete pending[k];
    }
    if (Object.keys(batch).length === 0) return;
    const remote = await savePlaybackPositions(batch);
    if (!serverSyncActive) return;
    mergeFromServer(remote, false);
  } catch {
    // Keep the changes and try again later, or on the next page load.
    for (const [k, v] of Object.entries(batch)) {
      const cur = pending[k];
      if (!cur || v.at >= cur.at) pending[k] = v;
    }
    if (serverSyncActive && getAuthToken()) schedulePush(5000);
  } finally {
    pushRunning = false;
    if (pushAgain) {
      pushAgain = false;
      schedulePush(300);
    }
  }
}

// Load the video positions saved for this site account and merge them with the list in
// this browser. Call after sign-in, before the first video can be opened.
export async function syncPositionsFromServer(): Promise<void> {
  serverSyncActive = false;
  if (!getAuthToken()) return;
  let remote: PositionMap;
  try {
    remote = await loadPlaybackPositions();
  } catch {
    // Server not reachable (or an older server): keep working with the local list.
    return;
  }
  serverSyncActive = true;
  mergeFromServer(remote, true);
  if (Object.keys(pending).length > 0) schedulePush(200);
}
