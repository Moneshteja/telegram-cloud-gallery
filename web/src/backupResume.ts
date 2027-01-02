// Client-side resume journal for ONGOING backup uploads only.
// - Fast synchronous journal in localStorage (survives instant tab kill / hard refresh).
// - Mirrored to a tiny IndexedDB database (cg-ongoing-uploads) as a backup store.
// - Zero raw file bytes are ever stored here (only metadata + 512 KB part bitset, < 1 KB per file).
// - Every record is removed immediately when its file finishes; when no uploads remain,
//   both the localStorage key and IndexedDB records are completely cleared.

const STORAGE_KEY = "backup_progress_v1";
const LEGACY_UPLOAD_PREFIX = "upload_progress:";
const MAX_RECORDS = 50;
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

const IDB_NAME = "cg-ongoing-uploads";
const IDB_VERSION = 1;
const IDB_STORE = "uploads";

export type ResumeSplit = {
  group: string;
  count: number;
  totalSize: number;
  partSize: number;
  mime: string;
  name: string;
};

export type ResumeUpload = {
  fileId: string;
  partSize: number;
  partCount: number;
  bits: string; // base64 of a bitset, one bit per uploaded part
  doneCount: number;
  partIndex?: number; // split part index (0-based) this in-flight upload belongs to
  dcId?: number;
};

export type ResumeRecord = {
  version: 1;
  updatedAt: number;
  mode: "bot" | "account";
  chatId: string;
  accountId: string | null;
  fileName?: string;
  totalSize?: number; // actual total size of the whole file (e.g. 4 GB across split parts)
  uploadedBytes?: number; // total bytes confirmed uploaded so far across all parts
  split: ResumeSplit | null;
  partsDone: number; // split parts fully sent
  upload: ResumeUpload | null; // in-flight Telegram part upload for the current split part or whole file
};

function isSafeKey(key: string): boolean {
  return !!key && key !== "__proto__" && key !== "constructor" && key !== "prototype";
}

/* ------------------------------ IndexedDB mirror ------------------------------ */

function idbAvailable(): boolean {
  return typeof indexedDB !== "undefined" && !!indexedDB;
}

let cachedDbPromise: Promise<IDBDatabase> | null = null;

function openUploadDb(): Promise<IDBDatabase> {
  if (!idbAvailable()) return Promise.reject(new Error("IndexedDB unavailable"));
  if (cachedDbPromise) return cachedDbPromise;
  cachedDbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, IDB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.createObjectStore(IDB_STORE, { keyPath: "key" });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        try { db.close(); } catch { /* ignore */ }
        cachedDbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      cachedDbPromise = null;
      reject(req.error || new Error("IndexedDB open failed"));
    };
  });
  return cachedDbPromise;
}

function idbPut(key: string, rec: ResumeRecord): void {
  if (!idbAvailable()) return;
  openUploadDb()
    .then((db) => {
      try {
        const tx = db.transaction(IDB_STORE, "readwrite");
        tx.objectStore(IDB_STORE).put({ key, record: rec, updatedAt: rec.updatedAt });
      } catch {
        cachedDbPromise = null;
      }
    })
    .catch(() => { /* fallback to localStorage only */ });
}

function idbDelete(key: string): void {
  if (!idbAvailable()) return;
  openUploadDb()
    .then((db) => {
      try {
        const tx = db.transaction(IDB_STORE, "readwrite");
        const store = tx.objectStore(IDB_STORE);
        store.delete(key);
        const countReq = store.count();
        tx.oncomplete = () => {
          if (countReq.result === 0) {
            try { db.close(); } catch { /* ignore */ }
            cachedDbPromise = null;
            try { indexedDB.deleteDatabase(IDB_NAME); } catch { /* ignore */ }
          }
        };
      } catch {
        cachedDbPromise = null;
      }
    })
    .catch(() => { /* ignore */ });
}

function getNativeResumeBridge(): {
  getResumeJournal?: () => string;
  setResumeJournal?: (json: string) => boolean;
  clearResumeJournal?: () => void;
} | null {
  if (typeof window === "undefined") return null;
  const b = (window as any).AndroidGallery;
  if (b && typeof b.getResumeJournal === "function" && typeof b.setResumeJournal === "function") return b;
  return null;
}

function readNativeMap(): Record<string, any> {
  const b = getNativeResumeBridge();
  if (!b || !b.getResumeJournal) return {};
  try {
    const raw = b.getResumeJournal();
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export async function hydrateResumes(): Promise<void> {
  let target: Record<string, any> = readMap();
  let changed = false;
  const now = Date.now();

  const mergeEntry = (key: string, rec: any) => {
    if (!isSafeKey(key) || !rec || typeof rec !== "object") return;
    if (typeof rec.updatedAt !== "number" || now - rec.updatedAt > MAX_AGE_MS) {
      idbDelete(key);
      return;
    }
    const existing = Object.prototype.hasOwnProperty.call(target, key) ? target[key] : null;
    if (!existing || (existing.updatedAt || 0) < rec.updatedAt) {
      target[key] = rec;
      changed = true;
    }
  };

  // First merge synchronous native Android SharedPreferences journal (survives instant SIGKILL/OOM).
  const nativeMap = readNativeMap();
  for (const k of Object.keys(nativeMap)) {
    mergeEntry(k, nativeMap[k]);
  }

  // Then merge IndexedDB mirror if available.
  if (idbAvailable()) {
    try {
      const db = await openUploadDb();
      const rows = await new Promise<{ key: string; record: ResumeRecord }[]>((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, "readonly");
        const req = tx.objectStore(IDB_STORE).getAll();
        req.onsuccess = () => {
          const list = Array.isArray(req.result) ? req.result : [];
          resolve(list as { key: string; record: ResumeRecord }[]);
        };
        req.onerror = () => reject(req.error);
      });
      for (const row of rows) {
        if (row) mergeEntry(row.key, row.record);
      }
    } catch {
      /* ignore */
    }
  }

  if (changed) {
    saveMap(target);
  }
}

/* ------------------------------ localStorage journal (async coalesced) ------------------------------ */

let cachedMap: Record<string, any> | null = null;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let flushPendingIdbKeys = new Set<string>();

function readMap(): Record<string, any> {
  if (cachedMap !== null) return cachedMap;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      const empty: Record<string, any> = {};
      cachedMap = empty;
      return empty;
    }
    const parsed = JSON.parse(raw);
    const out: Record<string, any> = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    cachedMap = out;
    return out;
  } catch {
    const empty: Record<string, any> = {};
    cachedMap = empty;
    return empty;
  }
}

function flushMapNow(flushIdb = false): void {
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  const map = cachedMap;
  if (!map) return;
  try {
    prune(map);
    const empty = Object.keys(map).length === 0;
    const json = empty ? "" : JSON.stringify(map);
    try {
      if (empty) localStorage.removeItem(STORAGE_KEY);
      else localStorage.setItem(STORAGE_KEY, json);
    } catch {
      /* ignore quota errors */
    }
    // Single JSON serialization reused for Android native async SharedPreferences writer.
    const b = getNativeResumeBridge();
    if (b) {
      try {
        if (empty) b.clearResumeJournal?.();
        else b.setResumeJournal?.(json);
      } catch {
        /* ignore */
      }
    }
    if (flushIdb && flushPendingIdbKeys.size > 0) {
      const keys = Array.from(flushPendingIdbKeys);
      flushPendingIdbKeys.clear();
      for (const k of keys) {
        const rec = Object.prototype.hasOwnProperty.call(map, k) ? map[k] : null;
        if (rec) idbPut(k, rec);
      }
    }
  } catch {
    /* ignore */
  }
}

function scheduleAsyncFlush(): void {
  if (flushTimer !== null) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flushMapNow(true);
  }, 0);
}

function saveMap(map: Record<string, any>, immediate = true): void {
  cachedMap = map;
  if (immediate) {
    flushMapNow(false);
  } else {
    scheduleAsyncFlush();
  }
}

function clearLegacyKey(key: string): void {
  try {
    localStorage.removeItem(LEGACY_UPLOAD_PREFIX + key);
  } catch {
    /* ignore */
  }
}

export function readResume(key: string): ResumeRecord | null {
  try {
    if (!isSafeKey(key)) return null;
    const parsed = readMap();
    if (!Object.prototype.hasOwnProperty.call(parsed, key)) return null;
    const rec = parsed[key];
    if (!rec || typeof rec !== "object") return null;
    return rec as ResumeRecord;
  } catch {
    return null;
  }
}

// Asynchronous by default (flushNow=false): updates RAM immediately and coalesces
// serialization + localStorage/IndexedDB/Android journal writes off the upload hot path.
export function writeResume(key: string, rec: ResumeRecord, flushNow = false): void {
  try {
    if (!isSafeKey(key)) return;
    const target = readMap();
    const saved: ResumeRecord = { ...rec, version: 1, updatedAt: Date.now() };
    saved.uploadedBytes = computeUploadedBytes(saved);
    target[key] = saved;
    if (flushNow) {
      flushPendingIdbKeys.delete(key);
      saveMap(target, true);
      idbPut(key, saved);
    } else {
      flushPendingIdbKeys.add(key);
      saveMap(target, false);
    }
  } catch {
    /* ignore */
  }
}

export function flushPendingResumes(): void {
  flushMapNow(true);
}

export function clearResume(key: string): void {
  try {
    if (!isSafeKey(key)) return;
    flushPendingIdbKeys.delete(key);
    const parsed = readMap();
    if (Object.prototype.hasOwnProperty.call(parsed, key)) {
      delete parsed[key];
      saveMap(parsed, true);
    }
    clearLegacyKey(key);
    idbDelete(key);
  } catch {
    /* ignore */
  }
}

export function listResumes(): { key: string; record: ResumeRecord }[] {
  try {
    const map = readMap();
    const before = Object.keys(map).length;
    prune(map);
    const keys = Object.keys(map);
    if (keys.length !== before) saveMap(map);
    return keys
      .filter((k) => isSafeKey(k) && map[k] && typeof map[k] === "object")
      .map((k) => ({ key: k, record: map[k] as ResumeRecord }))
      .sort((a, b) => (b.record.updatedAt || 0) - (a.record.updatedAt || 0));
  } catch {
    return [];
  }
}

export function computeUploadedBytes(rec: ResumeRecord): number {
  const total = rec.split?.totalSize || rec.totalSize || 0;
  let bytes = 0;
  if (rec.split && rec.partsDone > 0) {
    bytes += Math.min(total || Infinity, rec.partsDone * rec.split.partSize);
  }
  if (rec.upload && rec.upload.partCount > 0 && rec.upload.partSize > 0) {
    const partTotal = rec.split
      ? Math.max(0, Math.min(rec.split.partSize, rec.split.totalSize - (rec.partsDone || 0) * rec.split.partSize))
      : (rec.totalSize || rec.upload.partCount * rec.upload.partSize);
    if (typeof rec.upload.doneCount === "number" && rec.upload.doneCount >= 0) {
      bytes += Math.min(partTotal, rec.upload.doneCount * rec.upload.partSize);
    } else {
      const bits = base64ToBits(rec.upload.bits, rec.upload.partCount);
      bytes += doneBytesFor(bits, rec.upload.partCount, rec.upload.partSize, partTotal);
    }
  }
  if (total > 0) return Math.min(total, Math.max(0, bytes));
  return Math.max(0, bytes);
}

export function matchesResume(rec: ResumeRecord, mode: "bot" | "account", chatId: string, accountId?: string | null): boolean {
  // Match on mode and chat. Be lenient on accountId so a re-login in the same browser still resumes.
  if (rec.mode !== mode) return false;
  if (rec.chatId !== chatId) return false;
  const a = rec.accountId || null;
  const b = accountId || null;
  if (a !== null && b !== null && a !== b) return false;
  return true;
}

function prune(map: Record<string, any>): void {
  try {
    const now = Date.now();
    for (const k of Object.keys(map)) {
      const rec = map[k];
      if (!isSafeKey(k) || !rec || typeof rec !== "object" || typeof rec.updatedAt !== "number" || now - rec.updatedAt > MAX_AGE_MS) {
        delete map[k];
        idbDelete(k);
        clearLegacyKey(k);
      }
    }
    const keys = Object.keys(map);
    if (keys.length <= MAX_RECORDS) return;
    const sorted = keys.sort((a, b) => (map[a]?.updatedAt || 0) - (map[b]?.updatedAt || 0));
    const toRemove = sorted.slice(0, sorted.length - MAX_RECORDS);
    for (const k of toRemove) {
      delete map[k];
      idbDelete(k);
      clearLegacyKey(k);
    }
  } catch {
    /* ignore */
  }
}

// Bitset helpers for Telegram part uploads.
export function newBits(partCount: number): Uint8Array {
  return new Uint8Array(Math.max(1, Math.ceil(partCount / 8)));
}

export function setBit(bits: Uint8Array, id: number): void {
  if (id < 0) return;
  const byte = id >> 3;
  if (byte >= bits.length) return;
  bits[byte] |= 1 << (id & 7);
}

export function hasBit(bits: Uint8Array, id: number): boolean {
  if (id < 0) return false;
  const byte = id >> 3;
  if (byte >= bits.length) return false;
  return !!(bits[byte] & (1 << (id & 7)));
}

export function bitsToBase64(bits: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bits.length; i += 1) s += String.fromCharCode(bits[i]);
  return btoa(s);
}

export function base64ToBits(s: string, partCount: number): Uint8Array {
  const out = newBits(partCount);
  try {
    const bin = atob(s || "");
    for (let i = 0; i < bin.length && i < out.length; i += 1) out[i] = bin.charCodeAt(i);
  } catch {
    /* ignore */
  }
  return out;
}

export function countBits(bits: Uint8Array, partCount: number): number {
  let n = 0;
  for (let i = 0; i < partCount; i += 1) if (hasBit(bits, i)) n += 1;
  return n;
}

// Bytes already uploaded for a part set, approximated by part sizes.
export function doneBytesFor(bits: Uint8Array, partCount: number, partSize: number, totalSize: number): number {
  let n = 0;
  for (let i = 0; i < partCount; i += 1) {
    if (!hasBit(bits, i)) continue;
    const offset = i * partSize;
    n += Math.min(partSize, totalSize - offset);
  }
  return n;
}