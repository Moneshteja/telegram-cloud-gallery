import type { MediaRow } from "./db";
import type { MediaItem } from "./types";

export function toMediaItem(row: MediaRow): MediaItem {
  return {
    id: row.id,
    messageId: row.message_id,
    kind: row.kind,
    date: row.date,
    caption: row.caption,
    width: row.width,
    height: row.height,
    duration: row.duration,
    size: row.size,
    groupedId: row.grouped_id,
  };
}

export function encodeCursor(date: number, id: number): string {
  return Buffer.from(`${date}:${id}`, "utf8").toString("base64url");
}

export function decodeCursor(cursor: string): [number, number] | null {
  try {
    const raw = Buffer.from(cursor, "base64url").toString("utf8");
    const m = /^(-?\d+):(-?\d+)$/.exec(raw);
    if (!m) return null;
    const date = Number(m[1]);
    const id = Number(m[2]);
    if (!Number.isFinite(date) || !Number.isFinite(id)) return null;
    return [date, id];
  } catch {
    return null;
  }
}

export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}
