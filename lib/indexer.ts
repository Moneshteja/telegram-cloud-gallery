import { Api } from "telegram";
import { db, getSyncState, setSyncState } from "./db";
import { AppError, tgErrorText } from "./errors";
import { extractMedia, getConnectedClient, resolveChat } from "./telegram";
import type { IndexStatus } from "./types";

const g = globalThis as unknown as { __indexStatus?: IndexStatus };

function idleStatus(): IndexStatus {
  return { running: false, chatId: null, mode: null, scanned: 0, added: 0, error: null, startedAt: null, finishedAt: null };
}

export function getIndexStatus(): IndexStatus {
  return g.__indexStatus ?? idleStatus();
}

export async function startIndexing(chatId: string, requested: "sync" | "full"): Promise<IndexStatus> {
  const current = g.__indexStatus;
  if (current?.running) return current;

  const state = getSyncState()[chatId];
  const mode: "sync" | "full" = requested === "full" || !state ? "full" : "sync";
  const boundary = mode === "sync" && state ? state.minId : undefined;

  const status: IndexStatus = {
    running: true,
    chatId,
    mode,
    scanned: 0,
    added: 0,
    error: null,
    startedAt: Date.now(),
    finishedAt: null,
  };
  g.__indexStatus = status;
  void runIndex(chatId, status, boundary);
  return status;
}

async function runIndex(chatId: string, status: IndexStatus, boundary: number | undefined): Promise<void> {
  try {
    const client = await getConnectedClient();
    const entity = await resolveChat(client, chatId);
    const insert = db.prepare(`
      INSERT OR IGNORE INTO media
        (chat_id, message_id, grouped_id, kind, date, caption, mime, file_name, size, width, height, duration, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    let minId: number | undefined;
    let reachedBoundary = false;

    for await (const msg of client.iterMessages(entity, { limit: undefined })) {
      if (!(msg instanceof Api.Message)) continue;
      status.scanned += 1;
      if (minId === undefined || msg.id < minId) minId = msg.id;
      if (boundary !== undefined && msg.id <= boundary) {
        reachedBoundary = true;
        break;
      }
      const info = extractMedia(msg);
      if (!info) continue;
      const res = insert.run(
        chatId,
        msg.id,
        info.groupedId,
        info.kind,
        info.date,
        info.caption,
        info.mime,
        info.fileName,
        info.size,
        info.width,
        info.height,
        info.duration,
        Date.now(),
      );
      if (res.changes > 0) status.added += 1;
    }

    let newBoundary = minId ?? boundary ?? 0;
    if (boundary !== undefined && reachedBoundary) newBoundary = boundary;

    const all = getSyncState();
    all[chatId] = { minId: newBoundary, updatedAt: Date.now() };
    setSyncState(all);
  } catch (e) {
    status.error = e instanceof AppError ? e.message : tgErrorText(e);
    console.error("[index]", e instanceof Error ? e.message : e);
  } finally {
    status.running = false;
    status.finishedAt = Date.now();
  }
}
