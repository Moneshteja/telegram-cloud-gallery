// Local gallery storage for the bot app: collects bot updates, keeps the list,
// caches small previews and full files, and saves files to the phone.
import { AppError } from "./errors";
import * as bot from "./botApi";
import { idbClear, idbGet, idbGetAll, idbPut, idbPutMany } from "./botStore";
import type { ChatInfo, IndexStatus, MediaItem, YearCount } from "./types";

const PAGE_SIZE = 80;
const SYNC_KEY = "cg.bot.sync.v1";

type StoredItem = MediaItem & {
  chatId: string;
  chatTitle: string;
  chatKind: "group" | "channel";
  chatUsername: string | null;
  key: string;
};

function idleStatus(): IndexStatus {
  return { running: false, chatId: null, mode: null, scanned: 0, added: 0, error: null, startedAt: null, finishedAt: null };
}

let chatId = "";
let loadedFor = "";
let items: StoredItem[] = [];
let byKey = new Map<string, StoredItem>();
let indexStatus: IndexStatus = idleStatus();

export function getIndexStatus(): IndexStatus {
  // Return a copy: the live object is changed by the running sync.
  return { ...indexStatus };
}

export function reset(): void {
  chatId = "";
  loadedFor = "";
  items = [];
  byKey = new Map();
  indexStatus = idleStatus();
}

export async function loadChat(id: string): Promise<void> {
  if (loadedFor === id) return;
  chatId = id;
  loadedFor = id;
  items = [];
  byKey = new Map();
  indexStatus = idleStatus();
  try {
    const all = await idbGetAll<StoredItem>("media");
    for (const it of all) {
      if (it.chatId !== id) continue;
      items.push(it);
      byKey.set(it.key, it);
    }
  } catch {
    /* local storage not ready; the sync will fill it again */
  }
}

/* ------------------------------ sync state ------------------------------ */

function getSyncState(): Record<string, { updatedAt: number }> {
  try {
    const raw = localStorage.getItem(SYNC_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, { updatedAt: number }>;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function setSyncState(next: Record<string, { updatedAt: number }>): void {
  try {
    localStorage.setItem(SYNC_KEY, JSON.stringify(next));
  } catch {
    /* ignore */
  }
}

export function clearSyncState(): void {
  try {
    localStorage.removeItem(SYNC_KEY);
  } catch {
    /* ignore */
  }
}

export function isIndexed(id: string): boolean {
  return Object.prototype.hasOwnProperty.call(getSyncState(), id);
}

export function getTotals(): { total: number; photos: number; videos: number } {
  let photos = 0;
  let videos = 0;
  for (const it of items) {
    if (it.kind === "photo") photos += 1;
    else videos += 1;
  }
  return { total: items.length, photos, videos };
}

export function getTimeline(): YearCount[] {
  const byYear = new Map<string, number>();
  for (const it of items) {
    const year = String(new Date(it.date * 1000).getFullYear());
    byYear.set(year, (byYear.get(year) || 0) + 1);
  }
  return Array.from(byYear.entries())
    .map(([year, count]) => ({ year, count }))
    .sort((a, b) => Number(b.year) - Number(a.year));
}

function toItem(stored: StoredItem): MediaItem {
  return {
    id: stored.id,
    messageId: stored.messageId,
    kind: stored.kind,
    date: stored.date,
    caption: stored.caption,
    width: stored.width,
    height: stored.height,
    duration: stored.duration,
    size: stored.size,
    groupedId: stored.groupedId,
    mime: stored.mime,
    fileName: stored.fileName,
    fileId: stored.fileId,
    thumbFileId: stored.thumbFileId,
  };
}

export function query(params: URLSearchParams): { items: MediaItem[]; nextCursor: string | null } {
  const kind = params.get("kind");
  const fromRaw = params.get("from");
  const toRaw = params.get("to");
  const from = fromRaw ? Number(fromRaw) : null;
  const to = toRaw ? Number(toRaw) : null;
  const q = (params.get("q") || "").trim().toLowerCase();
  const cursor = Math.max(0, Number(params.get("cursor") || "0") || 0);

  let list: StoredItem[] = items;
  if (kind === "photo" || kind === "video") list = list.filter((i) => i.kind === kind);
  if (from !== null && Number.isFinite(from)) list = list.filter((i) => i.date >= from);
  if (to !== null && Number.isFinite(to)) list = list.filter((i) => i.date <= to);
  if (q) list = list.filter((i) => (i.caption || "").toLowerCase().includes(q));

  const sorted = [...list].sort((a, b) => b.date - a.date || b.messageId - a.messageId);
  const page = sorted.slice(cursor, cursor + PAGE_SIZE).map(toItem);
  const nextCursor = cursor + PAGE_SIZE < sorted.length ? String(cursor + PAGE_SIZE) : null;
  return { items: page, nextCursor };
}

/* ------------------------------ reading updates ------------------------------ */

function updateToItem(update: bot.BotUpdate): StoredItem | null {
  const msg =
    update.message ?? update.channel_post ?? update.edited_message ?? update.edited_channel_post ?? null;
  if (!msg || !msg.chat || typeof msg.message_id !== "number") return null;
  const media = bot.extractBotMedia(msg);
  if (!media) return null;
  const chat = msg.chat;
  const itemChatId = String(chat.id);
  return {
    id: msg.message_id,
    messageId: msg.message_id,
    chatId: itemChatId,
    chatTitle: bot.chatTitleOf(chat),
    chatKind: chat.type === "channel" ? "channel" : "group",
    chatUsername: chat.username ?? null,
    key: `${itemChatId}:${msg.message_id}`,
    kind: media.kind,
    date: media.date,
    caption: media.caption,
    width: media.width,
    height: media.height,
    duration: media.duration,
    size: media.size,
    groupedId: media.groupedId,
    mime: media.mime,
    fileName: media.fileName,
    fileId: media.fileId,
    thumbFileId: media.thumbFileId,
  };
}

let lock: Promise<unknown> = Promise.resolve();

// One Telegram poll at a time (the gallery sync and the chat list both read updates).
function withLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = lock.then(fn, fn);
  lock = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

async function collectUpdates(token: string, onUpdate?: () => void): Promise<StoredItem[]> {
  const collected: StoredItem[] = [];
  for (let round = 0; round < 50; round += 1) {
    const updates = await bot.getUpdates(token, bot.loadOffset());
    if (!updates.length) break;
    const fresh: StoredItem[] = [];
    let maxUpdateId = -1;
    for (const u of updates) {
      if (typeof u.update_id === "number" && u.update_id > maxUpdateId) maxUpdateId = u.update_id;
      onUpdate?.();
      const item = updateToItem(u);
      if (item) fresh.push(item);
    }
    // Save the items on the phone first, then confirm the updates on Telegram
    // (getUpdates with a higher offset deletes them from Telegram).
    await idbPutMany("media", fresh);
    if (maxUpdateId >= 0) bot.saveOffset(maxUpdateId + 1);
    for (const it of fresh) collected.push(it);
    if (updates.length < 100) break;
  }
  return collected;
}

function mergeIntoMemory(fresh: StoredItem[]): number {
  let added = 0;
  for (const item of fresh) {
    if (item.chatId !== loadedFor) continue;
    const prev = byKey.get(item.key);
    if (prev) {
      const i = items.indexOf(prev);
      if (i >= 0) items[i] = item;
      byKey.set(item.key, item);
    } else {
      byKey.set(item.key, item);
      items.push(item);
      added += 1;
    }
  }
  return added;
}

export function startIndex(requested: "sync" | "full"): IndexStatus {
  if (indexStatus.running) return { ...indexStatus };
  const id = chatId;
  if (!id) throw new AppError("NO_CHAT", "Choose a chat first.");
  const token = bot.loadSettings().token;
  if (!token) throw new AppError("NOT_CONNECTED", "Connect your bot first.", 401);

  const status: IndexStatus = {
    running: true,
    chatId: id,
    mode: requested === "full" ? "full" : "sync",
    scanned: 0,
    added: 0,
    error: null,
    startedAt: Date.now(),
    finishedAt: null,
  };
  indexStatus = status;
  void withLock(async () => {
    try {
      const fresh = await collectUpdates(token, () => {
        status.scanned += 1;
      });
      status.added = mergeIntoMemory(fresh);
      const all = getSyncState();
      all[id] = { updatedAt: Date.now() };
      setSyncState(all);
    } catch (e) {
      status.error = e instanceof AppError ? e.message : e instanceof Error && e.message ? e.message : "Sync failed.";
      console.error("[sync]", e);
    } finally {
      status.running = false;
      status.finishedAt = Date.now();
    }
  });
  return { ...status };
}

async function listChatsFromDb(): Promise<ChatInfo[]> {
  const all = await idbGetAll<StoredItem>("media");
  const found = new Map<string, ChatInfo>();
  for (const it of all) {
    if (!found.has(it.chatId)) {
      found.set(it.chatId, {
        id: it.chatId,
        title: it.chatTitle || "Untitled chat",
        kind: it.chatKind === "channel" ? "channel" : "group",
        username: it.chatUsername ?? null,
        members: null,
      });
    }
  }
  return Array.from(found.values()).sort((a, b) => a.title.localeCompare(b.title));
}

// Read pending updates from Telegram, then list the chats the bot has seen media in.
export async function discoverChats(): Promise<ChatInfo[]> {
  const token = bot.loadSettings().token;
  if (!token) throw new AppError("NOT_CONNECTED", "Connect your bot first.", 401);
  await withLock(() => collectUpdates(token));
  return listChatsFromDb();
}

/* ------------------------------ previews ------------------------------ */

const thumbUrls = new Map<string, string>();
const thumbInflight = new Map<string, Promise<string | null>>();

export async function thumbUrl(item: MediaItem): Promise<string | null> {
  const key = `${chatId}:${item.messageId}`;
  const saved = thumbUrls.get(key);
  if (saved) return saved;
  const running = thumbInflight.get(key);
  if (running) return running;

  const task = (async (): Promise<string | null> => {
    try {
      let blob: Blob | undefined;
      try {
        const stored = await idbGet<{ key: string; blob: Blob }>("thumbs", key);
        if (stored?.blob && stored.blob.size > 0) blob = stored.blob;
      } catch {
        /* ignore cache errors */
      }
      if (!blob) {
        if (!item.thumbFileId) return null;
        const token = bot.loadSettings().token;
        if (!token) return null;
        const file = await bot.getFile(token, item.thumbFileId);
        if (!file.file_path) return null;
        const bytes = await bot.downloadBytes(token, file.file_path);
        if (bytes.length < 64) return null;
        blob = new Blob([bytes as unknown as BlobPart], { type: "image/jpeg" });
        try {
          await idbPut("thumbs", { key, blob });
        } catch {
          /* ignore cache errors */
        }
      }
      const url = URL.createObjectURL(blob);
      thumbUrls.set(key, url);
      return url;
    } catch (e) {
      console.error(`[thumb] id=${item.messageId}:`, e instanceof Error ? e.message : e);
      return null;
    } finally {
      thumbInflight.delete(key);
    }
  })();

  thumbInflight.set(key, task);
  return task;
}

/* ------------------------------ full files ------------------------------ */

export type FileResult = { url: string; blob: Blob; name: string; mime: string };

const fileData = new Map<string, FileResult>();
const fileInflight = new Map<string, Promise<FileResult>>();

function extFor(item: MediaItem): string {
  const fromName = item.fileName || "";
  const dot = fromName.lastIndexOf(".");
  const ext = dot >= 0 ? fromName.slice(dot).toLowerCase() : "";
  if (/^\.[a-z0-9]{1,5}$/.test(ext)) return ext;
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
  return map[(item.mime || "").toLowerCase()] || (item.kind === "photo" ? ".jpg" : ".mp4");
}

export function fileNameFor(item: MediaItem): string {
  return `${item.kind}-${item.messageId}${extFor(item)}`;
}

export async function getFile(item: MediaItem): Promise<FileResult> {
  const key = `${chatId}:${item.messageId}`;
  const cached = fileData.get(key);
  if (cached) return cached;
  const running = fileInflight.get(key);
  if (running) return running;

  const task = (async (): Promise<FileResult> => {
    try {
      const mime = item.mime || (item.kind === "photo" ? "image/jpeg" : "video/mp4");
      const name = fileNameFor(item);
      let blob: Blob | undefined;
      try {
        const stored = await idbGet<{ key: string; blob: Blob }>("files", key);
        if (stored?.blob && stored.blob.size > 0) blob = stored.blob;
      } catch {
        /* ignore cache errors */
      }
      if (!blob) {
        if (!item.fileId) throw new AppError("NO_FILE", "This item cannot be downloaded.", 404);
        const token = bot.loadSettings().token;
        if (!token) throw new AppError("NOT_CONNECTED", "Connect your bot first.", 401);
        if (item.size && item.size > 20 * 1024 * 1024) {
          throw new AppError("TOO_BIG", "Telegram will not let a bot download files larger than 20 MB.", 413);
        }
        const file = await bot.getFile(token, item.fileId);
        if (!file.file_path) throw new AppError("NO_FILE", "Telegram did not return this file. Try Sync new.", 404);
        if (file.file_size && file.file_size > 20 * 1024 * 1024) {
          throw new AppError("TOO_BIG", "Telegram will not let a bot download files larger than 20 MB.", 413);
        }
        const bytes = await bot.downloadBytes(token, file.file_path);
        if (!bytes.length) throw new AppError("EMPTY_FILE", "Telegram returned an empty file for this item.", 502);
        blob = new Blob([bytes as unknown as BlobPart], { type: mime });
        try {
          await idbPut("files", { key, blob, mime, name });
        } catch {
          /* cache is full: still show this file for now */
        }
      }
      const url = URL.createObjectURL(blob);
      const result: FileResult = { url, blob, name, mime };
      fileData.set(key, result);
      return result;
    } finally {
      fileInflight.delete(key);
    }
  })();

  fileInflight.set(key, task);
  return task;
}

export async function clearFiles(): Promise<void> {
  for (const file of fileData.values()) {
    try {
      URL.revokeObjectURL(file.url);
    } catch {
      /* ignore */
    }
  }
  fileData.clear();
  try {
    await idbClear("files");
  } catch {
    /* ignore */
  }
}

// Used when the bot is disconnected (or a different bot is connected): remove all local data.
export async function clearAll(): Promise<void> {
  reset();
  clearSyncState();
  bot.clearOffset();
  for (const url of thumbUrls.values()) {
    try {
      URL.revokeObjectURL(url);
    } catch {
      /* ignore */
    }
  }
  thumbUrls.clear();
  await clearFiles();
  try {
    await idbClear("thumbs");
  } catch {
    /* ignore */
  }
  try {
    await idbClear("media");
  } catch {
    /* ignore */
  }
}

/* ------------------------------ saving files ------------------------------ */

type AndroidBridge = {
  beginSave?: (name: string, mime: string) => string;
  writeChunk?: (id: string, base64: string) => string;
  endSave?: (id: string) => string;
};

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    const part = bytes.subarray(i, i + step);
    binary += String.fromCharCode.apply(null, Array.from(part) as unknown as number[]);
  }
  return btoa(binary);
}

export async function saveBlob(name: string, mime: string, blob: Blob): Promise<void> {
  const bridge = (window as unknown as { AndroidGallery?: AndroidBridge }).AndroidGallery;
  if (bridge?.beginSave && bridge.writeChunk && bridge.endSave) {
    const id = bridge.beginSave(name, mime);
    if (!id || id.indexOf("ERR") === 0) {
      throw new Error(id.replace(/^ERR:?/, "") || "Could not save the file.");
    }
    try {
      const chunkSize = 512 * 1024;
      for (let offset = 0; offset < blob.size; offset += chunkSize) {
        const buffer = await blob.slice(offset, offset + chunkSize).arrayBuffer();
        const err = bridge.writeChunk(id, bytesToBase64(new Uint8Array(buffer)));
        if (err) throw new Error(err);
      }
      const err = bridge.endSave(id);
      if (err) throw new Error(err);
    } catch (e) {
      try {
        bridge.endSave(id);
      } catch {
        /* ignore */
      }
      throw e;
    }
    return;
  }

  // Plain browser fallback (not the Android app).
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
