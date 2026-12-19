import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import type { MediaKind } from "./types";

export const DATA_DIR = path.join(process.cwd(), "data");
export const THUMBS_DIR = path.join(DATA_DIR, "thumbs");
export const CACHE_DIR = path.join(DATA_DIR, "cache");

export type MediaRow = {
  id: number;
  chat_id: string;
  message_id: number;
  grouped_id: string | null;
  kind: MediaKind;
  date: number;
  caption: string | null;
  mime: string | null;
  file_name: string | null;
  size: number | null;
  width: number | null;
  height: number | null;
  duration: number | null;
  created_at: number;
};

type DB = Database.Database;

function open(): DB {
  fs.mkdirSync(THUMBS_DIR, { recursive: true });
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const db = new Database(path.join(DATA_DIR, "gallery.db"));
  db.pragma("journal_mode = WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS media (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id TEXT NOT NULL,
      message_id INTEGER NOT NULL,
      grouped_id TEXT,
      kind TEXT NOT NULL,
      date INTEGER NOT NULL,
      caption TEXT,
      mime TEXT,
      file_name TEXT,
      size INTEGER,
      width INTEGER,
      height INTEGER,
      duration INTEGER,
      created_at INTEGER NOT NULL,
      UNIQUE(chat_id, message_id)
    );
    CREATE INDEX IF NOT EXISTS idx_media_chat_date ON media(chat_id, date DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_media_kind ON media(chat_id, kind);
  `);
  return db;
}

const g = globalThis as unknown as { __galleryDb?: DB };
export const db: DB = g.__galleryDb ?? (g.__galleryDb = open());

export function getSetting(key: string): string | undefined {
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
  return row?.value;
}

export function setSetting(key: string, value: string): void {
  db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
}

export function deleteSetting(key: string): void {
  db.prepare("DELETE FROM settings WHERE key = ?").run(key);
}

export function getJSON<T>(key: string, fallback: T): T {
  const raw = getSetting(key);
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function getSelectedChat(): { id: string; title: string } | null {
  return getJSON<{ id: string; title: string } | null>("chat", null);
}

export type SyncStateEntry = { minId: number; updatedAt: number };

export function getSyncState(): Record<string, SyncStateEntry> {
  return getJSON<Record<string, SyncStateEntry>>("sync_state", {});
}

export function setSyncState(state: Record<string, SyncStateEntry>): void {
  setSetting("sync_state", JSON.stringify(state));
}
