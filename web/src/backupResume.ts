// Client-side resume journal for backup uploads.
// Stored in localStorage of this browser only. Records are removed when a file finishes.
// Keys are file signatures (name|size|lastModified or Android sig) or picked files.

const STORAGE_KEY = "backup_progress_v1";
const MAX_RECORDS = 50;
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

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
};

export type ResumeRecord = {
  version: 1;
  updatedAt: number;
  mode: "bot" | "account";
  chatId: string;
  accountId: string | null;
  split: ResumeSplit | null;
  partsDone: number; // split parts fully sent
  upload: ResumeUpload | null; // in-flight Telegram part upload for the current split part or whole file
};

function isSafeKey(key: string): boolean {
  return !!key && key !== "__proto__" && key !== "constructor" && key !== "prototype";
}

export function readResume(key: string): ResumeRecord | null {
  try {
    if (!isSafeKey(key)) return null;
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    if (!Object.prototype.hasOwnProperty.call(parsed, key)) return null;
    const rec = parsed[key];
    if (!rec || typeof rec !== "object") return null;
    return rec as ResumeRecord;
  } catch {
    return null;
  }
}

export function writeResume(key: string, rec: ResumeRecord): void {
  try {
    if (!isSafeKey(key)) return;
    const raw = localStorage.getItem(STORAGE_KEY);
    const map: any = raw ? JSON.parse(raw) : {};
    const target: Record<string, any> = (map && typeof map === "object" && !Array.isArray(map)) ? map : {};
    target[key] = { ...rec, version: 1, updatedAt: Date.now() };
    prune(target);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(target));
  } catch {
    /* ignore */
  }
}

export function clearResume(key: string): void {
  try {
    if (!isSafeKey(key)) return;
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    if (!Object.prototype.hasOwnProperty.call(parsed, key)) return;
    delete parsed[key];
    localStorage.setItem(STORAGE_KEY, JSON.stringify(parsed));
  } catch {
    /* ignore */
  }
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
      if (!rec || typeof rec !== "object" || typeof rec.updatedAt !== "number" || now - rec.updatedAt > MAX_AGE_MS) {
        delete map[k];
      }
    }
    const keys = Object.keys(map);
    if (keys.length <= MAX_RECORDS) return;
    const sorted = keys.sort((a, b) => (map[a]?.updatedAt || 0) - (map[b]?.updatedAt || 0));
    const toRemove = sorted.slice(0, sorted.length - MAX_RECORDS);
    for (const k of toRemove) delete map[k];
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