// Browser-side cache for resumable uploads.
// Uploads are keyed per browser (localStorage). They are removed after a
// successful send, so they do not pile up in the browser.

export type UploadProgress = {
  key: string;
  mode: "bot" | "account";
  name: string;
  size: number;
  lastModified: number;
  // Split-part uploads (bot parts or account 1.9 GB parts).
  group?: string;
  partSize?: number;
  completed: number[]; // part indices that are already sent
  // Single big account upload (Telegram FileUploader parts, 512 KB).
  fileId?: string; // BigInt as decimal string
  bigPartSize?: number;
  bigCompleted?: number[];
  dcId?: number;
  isBig?: boolean;
  totalParts?: number;
  updatedAt: number;
};

const PREFIX = "upload_progress:";

function storageKey(key: string): string {
  return PREFIX + key;
}

export function loadUploadProgress(key: string): UploadProgress | null {
  try {
    const raw = localStorage.getItem(storageKey(key));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as UploadProgress;
    if (!parsed || parsed.key !== key) return null;
    if (parsed.size <= 0) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function saveUploadProgress(progress: UploadProgress): void {
  try {
    progress.updatedAt = Date.now();
    localStorage.setItem(storageKey(progress.key), JSON.stringify(progress));
  } catch {
    /* ignore quota errors */
  }
}

export function clearUploadProgress(key: string): void {
  try {
    localStorage.removeItem(storageKey(key));
  } catch {
    /* ignore */
  }
}

// Remove stale entries older than 7 days.
export function pruneUploadProgress(): void {
  try {
    const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
    const toRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (!k || !k.startsWith(PREFIX)) continue;
      try {
        const parsed = JSON.parse(localStorage.getItem(k) || "{}") as UploadProgress;
        if (!parsed || !parsed.updatedAt || parsed.updatedAt < cutoff) toRemove.push(k);
      } catch {
        toRemove.push(k);
      }
    }
    for (const k of toRemove) localStorage.removeItem(k);
  } catch {
    /* ignore */
  }
}