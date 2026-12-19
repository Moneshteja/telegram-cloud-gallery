import fs from "node:fs";
import path from "node:path";
import { CACHE_DIR, THUMBS_DIR } from "./db";
import type { MediaRow } from "./db";
import { AppError } from "./errors";
import { downloadFullToFile, downloadThumb, fetchMessage } from "./telegram";

type Inflight = {
  thumbs: Map<string, Promise<string | null>>;
  files: Map<string, Promise<string>>;
};

const g = globalThis as unknown as { __fileInflight?: Inflight };
const inflight: Inflight = g.__fileInflight ?? (g.__fileInflight = { thumbs: new Map(), files: new Map() });

function safeDir(base: string, chatId: string): string {
  const dir = path.join(base, chatId.replace(/[^a-zA-Z0-9_-]/g, "_"));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function thumbPath(row: MediaRow): string {
  return path.join(safeDir(THUMBS_DIR, row.chat_id), `${row.message_id}.jpg`);
}

export function extFor(row: MediaRow): string {
  const fromName = row.file_name ? path.extname(row.file_name).toLowerCase() : "";
  if (/^\.[a-z0-9]{1,5}$/.test(fromName)) return fromName;
  const map: Record<string, string> = {
    "image/jpeg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
    "image/gif": ".gif",
    "video/mp4": ".mp4",
    "video/webm": ".webm",
    "video/quicktime": ".mov",
    "video/x-matroska": ".mkv",
  };
  return map[(row.mime || "").toLowerCase()] || (row.kind === "photo" ? ".jpg" : ".mp4");
}

function filePath(row: MediaRow): string {
  return path.join(safeDir(CACHE_DIR, row.chat_id), `${row.message_id}${extFor(row)}`);
}

export async function ensureThumb(row: MediaRow): Promise<string | null> {
  const dest = thumbPath(row);
  if (fs.existsSync(dest)) return dest;
  const running = inflight.thumbs.get(dest);
  if (running) return running;

  const task = (async (): Promise<string | null> => {
    try {
      const msg = await fetchMessage(row.chat_id, row.message_id);
      if (!msg) return null;
      const buffer = await downloadThumb(msg, 320);
      if (!buffer) return null;
      const tmp = `${dest}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, buffer);
      fs.renameSync(tmp, dest);
      return dest;
    } catch (e) {
      console.error(`[thumb] id=${row.id}:`, e instanceof Error ? e.message : e);
      return null;
    } finally {
      inflight.thumbs.delete(dest);
    }
  })();

  inflight.thumbs.set(dest, task);
  return task;
}

export async function ensureFile(row: MediaRow): Promise<string> {
  const dest = filePath(row);
  if (fs.existsSync(dest) && fs.statSync(dest).size > 0) return dest;
  const running = inflight.files.get(dest);
  if (running) return running;

  const task = (async (): Promise<string> => {
    const tmp = `${dest}.${process.pid}.${Date.now()}.part`;
    try {
      const msg = await fetchMessage(row.chat_id, row.message_id);
      if (!msg) {
        throw new AppError("NOT_FOUND", "This message is no longer in the chat.", 404);
      }
      await downloadFullToFile(msg, tmp);
      let size = 0;
      try {
        size = fs.statSync(tmp).size;
      } catch {
        size = 0;
      }
      if (size === 0) {
        throw new AppError("EMPTY_FILE", "Telegram returned an empty file for this item.", 502);
      }
      fs.renameSync(tmp, dest);
      return dest;
    } catch (e) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        /* ignore */
      }
      throw e;
    } finally {
      inflight.files.delete(dest);
    }
  })();

  inflight.files.set(dest, task);
  return task;
}
