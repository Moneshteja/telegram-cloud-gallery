import type { MediaKind } from "./types";

// A big file is sent as several Telegram documents. Every part carries a small
// text marker in its caption. The gallery reads the marker and joins the parts
// back into one item.
export type SplitMarker = {
  group: string;
  index: number;
  count: number;
  totalSize: number;
  partSize: number;
  mime: string;
  name: string;
};

const PREFIX = "CGSPLIT1";

// Bot files larger than this are split, so every part stays under the 20 MB bot download limit.
export const BOT_PART_SIZE = 19 * 1024 * 1024;
// Account files larger than this are split, so every part stays under the 2 GB upload limit.
export const ACCOUNT_PART_SIZE = 1900 * 1024 * 1024;

export function newSplitGroup(): string {
  try {
    const bytes = new Uint8Array(6);
    crypto.getRandomValues(bytes);
    let rand = "";
    for (let i = 0; i < bytes.length; i += 1) rand += bytes[i].toString(36).padStart(2, "0");
    return `${Date.now().toString(36)}${rand.slice(0, 8)}`;
  } catch {
    return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  }
}

function cleanName(name: string): string {
  return String(name || "file").replace(/[|\r\n]+/g, " ").trim().slice(0, 300) || "file";
}

function cleanMime(mime: string): string {
  return String(mime || "").split("|")[0].trim().slice(0, 100);
}

export function makeSplitCaption(marker: SplitMarker): string {
  return [
    PREFIX,
    marker.group,
    marker.index,
    marker.count,
    marker.totalSize,
    marker.partSize,
    cleanMime(marker.mime),
    cleanName(marker.name),
  ].join("|");
}

export function parseSplitCaption(caption: string | null | undefined): SplitMarker | null {
  if (!caption) return null;
  const s = String(caption).trim();
  if (!s.startsWith(`${PREFIX}|`)) return null;
  const parts = s.split("|");
  if (parts.length < 8) return null;
  const group = parts[1];
  const index = Number(parts[2]);
  const count = Number(parts[3]);
  const totalSize = Number(parts[4]);
  const partSize = Number(parts[5]);
  const mime = cleanMime(parts[6]);
  const name = parts.slice(7).join("|").trim();
  if (!group || !name) return null;
  if (!Number.isInteger(index) || !Number.isInteger(count) || count < 1 || index < 0 || index >= count) return null;
  if (!Number.isFinite(totalSize) || totalSize <= 0) return null;
  if (!Number.isFinite(partSize) || partSize <= 0) return null;
  return { group, index, count, totalSize, partSize, mime, name };
}

// File name for one Telegram part, for example "clip.part001.mp4".
export function partFileName(name: string, index: number, count: number): string {
  const clean = cleanName(name);
  const part = `.part${String(index + 1).padStart(3, "0")}`;
  const suffix = count > 1 ? part : "";
  const dot = clean.lastIndexOf(".");
  if (dot > 0 && dot < clean.length - 1) return `${clean.slice(0, dot)}${suffix}${clean.slice(dot)}`;
  return `${clean}${suffix}`;
}

export function guessMimeFromName(name: string): string {
  const low = String(name || "").toLowerCase();
  const map: Record<string, string> = {
    ".mp4": "video/mp4", ".m4v": "video/mp4", ".mov": "video/quicktime", ".mkv": "video/x-matroska",
    ".webm": "video/webm", ".avi": "video/x-msvideo", ".3gp": "video/3gpp",
    ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".gif": "image/gif", ".webp": "image/webp",
    ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".wav": "audio/wav", ".ogg": "audio/ogg", ".opus": "audio/ogg", ".flac": "audio/flac",
    ".pdf": "application/pdf", ".apk": "application/vnd.android.package-archive", ".zip": "application/zip",
  };
  for (const [ext, mime] of Object.entries(map)) if (low.endsWith(ext)) return mime;
  return "application/octet-stream";
}

export function kindForSplitName(name: string, mime: string): MediaKind {
  const m = String(mime || "").toLowerCase();
  const low = String(name || "").toLowerCase();
  if (m.startsWith("image/")) return "photo";
  if (m.startsWith("video/")) return "video";
  if (m.startsWith("audio/")) return "audio";
  if (low.endsWith(".apk") || m.includes("android.package") || m.includes("apk")) return "apk";
  if (m.startsWith("application/") || m.startsWith("text/") || /\.(pdf|docx?|xlsx?|pptx?|txt|zip|rar|7z|json|xml|csv)$/i.test(low)) return "document";
  return "other";
}
