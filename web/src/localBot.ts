// Local Telegram bot helpers. Everything runs in this browser and talks straight
// to Telegram. Bot tokens, chat lists and media data never go to our server.
import { AppError } from "./errors";
import type { MediaKind, UserInfo } from "./types";
import { BOT_PART_SIZE, guessMimeFromName, makeSplitCaption, newSplitGroup, partFileName } from "./split";
import * as backupResume from "./backupResume";

const API = "https://api.telegram.org";
const BOTS_KEY = "cg_local_bots_v1";
const OFFSET_PREFIX = "cg_local_bot_offset_";
const BACKUP_KEY = "cg_backup_bot_v1";

export type LocalBot = {
  id: string;
  token: string;
  user: UserInfo | null;
  chat: { id: string; title: string } | null;
};

type BotsState = { bots: LocalBot[]; active: string | null };

export type LocalBotItem = {
  chatId: string;
  chatTitle: string;
  chatKind: "group" | "channel";
  chatUsername: string | null;
  messageId: number;
  kind: MediaKind;
  date: number;
  caption: string | null;
  width: number | null;
  height: number | null;
  duration: number | null;
  size: number | null;
  groupedId: string | null;
  mime: string | null;
  fileName: string | null;
  fileId: string | null;
  thumbFileId: string | null;
};

/* ------------------------------ settings ------------------------------ */

function loadState(): BotsState {
  try {
    const raw = localStorage.getItem(BOTS_KEY);
    if (!raw) return { bots: [], active: null };
    const p = JSON.parse(raw) as Partial<BotsState>;
    const bots = Array.isArray(p.bots) ? p.bots.filter((b) => b && typeof b.id === "string" && typeof b.token === "string") : [];
    return { bots, active: typeof p.active === "string" ? p.active : null };
  } catch {
    return { bots: [], active: null };
  }
}

function saveState(state: BotsState): void {
  try {
    localStorage.setItem(BOTS_KEY, JSON.stringify(state));
  } catch {
    /* ignore */
  }
}

export function listBots(): LocalBot[] {
  const state = loadState();
  return state.bots.map((b) => ({ id: b.id, token: b.token, user: b.user || null, chat: b.chat || null }));
}

export function getActiveBot(): LocalBot | null {
  const state = loadState();
  if (!state.active) return null;
  const b = state.bots.find((x) => x.id === state.active);
  return b ? { id: b.id, token: b.token, user: b.user || null, chat: b.chat || null } : null;
}

export function activeBotId(): string | null {
  return loadState().active;
}

export function getBot(id: string): LocalBot | null {
  const b = loadState().bots.find((x) => x.id === id);
  return b ? { id: b.id, token: b.token, user: b.user || null, chat: b.chat || null } : null;
}

function botIdOf(item: { id: string } | string): string {
  const raw = typeof item === "string" ? item : item.id;
  return raw.startsWith("bot:") ? raw.slice(4) : raw;
}

export function clearLocalBots(): void {
  try {
    localStorage.removeItem(BOTS_KEY);
    localStorage.removeItem(BACKUP_KEY);
    localStorage.removeItem("backup_bot_chat_id");
    localStorage.removeItem("backup_bot_chat_title");
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (k && k.startsWith(OFFSET_PREFIX)) keys.push(k);
    }
    for (const k of keys) localStorage.removeItem(k);
  } catch {
    /* ignore */
  }
}

/* ------------------------------ Bot API ------------------------------ */

export function normalizeToken(raw: string): string {
  return String(raw ?? "")
    .trim()
    .replace(/^bot(?=\d)/i, "");
}

export function isTokenFormat(token: string): boolean {
  return /^\d{3,}:[A-Za-z0-9_-]{20,}$/.test(token);
}

type BotResponse<T> = { ok: boolean; result?: T; error_code?: number; description?: string };

export type BotUser = {
  id: number;
  is_bot?: boolean;
  first_name?: string;
  last_name?: string;
  username?: string;
};

export type BotChat = {
  id: number;
  type?: string;
  title?: string;
  username?: string;
  first_name?: string;
  last_name?: string;
};

async function withTimeout<T>(ms: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await work(ctrl.signal);
  } finally {
    clearTimeout(timer);
  }
}

function botMessage(description: string, errorCode: number): string {
  const d = String(description || "");
  if (errorCode === 401 || /unauthorized/i.test(d)) {
    return "Telegram did not accept this bot token. Check the token from @BotFather and try again.";
  }
  if (errorCode === 409 || /webhook/i.test(d)) {
    return "This bot has a webhook set. Remove the webhook first, then connect it again.";
  }
  if (errorCode === 429) return "Telegram is busy right now. Wait a moment and try again.";
  if (errorCode === 403 || /blocked by the user|bot was blocked|chat not found|bot is not a member/i.test(d)) {
    return "The bot cannot use this chat. Add the bot to the chat, or make it an admin, and try again.";
  }
  if (/too big|too large/i.test(d)) return "Telegram will not let a bot download files larger than 20 MB.";
  return d || `Telegram answered with code ${errorCode}. Try again.`;
}

async function call<T>(token: string, method: string, params?: Record<string, unknown>): Promise<T> {
  let res: Response;
  try {
    res = await withTimeout(30000, (signal) =>
      fetch(`${API}/bot${token}/${method}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(params || {}),
        signal,
      }),
    );
  } catch {
    throw new AppError("NETWORK", "Cannot reach Telegram. Check your internet connection and try again.", 503);
  }
  let data: BotResponse<T>;
  try {
    data = (await res.json()) as BotResponse<T>;
  } catch {
    throw new AppError("BAD_RESPONSE", "Telegram sent an unexpected reply. Try again.", 502);
  }
  if (!data || data.ok !== true) {
    const errorCode = data?.error_code ?? res.status;
    const description = data?.description || "";
    const code = errorCode === 401 ? "BAD_TOKEN" : errorCode === 409 ? "WEBHOOK" : errorCode === 429 ? "RATE_LIMIT" : "BOT_API";
    throw new AppError(code, botMessage(description, errorCode), res.status || 502);
  }
  return data.result as T;
}

export async function getMe(token: string): Promise<BotUser> {
  return call<BotUser>(token, "getMe");
}

export function toUserInfo(u: BotUser): UserInfo {
  const name = [u.first_name, u.last_name].filter(Boolean).join(" ") || "Telegram bot";
  return { id: String(u.id), name, username: u.username ?? null };
}

export type BotUpdate = {
  update_id: number;
  message?: Record<string, unknown>;
  channel_post?: Record<string, unknown>;
  edited_message?: Record<string, unknown>;
  edited_channel_post?: Record<string, unknown>;
};

async function getUpdates(token: string, offset: number): Promise<BotUpdate[]> {
  const result = await call<BotUpdate[]>(token, "getUpdates", {
    offset,
    limit: 100,
    timeout: 0,
    allowed_updates: ["message", "channel_post", "edited_message", "edited_channel_post"],
  });
  return Array.isArray(result) ? result : [];
}

function loadOffset(botId: string): number {
  try {
    return Math.max(0, Math.floor(Number(localStorage.getItem(OFFSET_PREFIX + botId) || "0") || 0));
  } catch {
    return 0;
  }
}

function saveOffset(botId: string, n: number): void {
  try {
    localStorage.setItem(OFFSET_PREFIX + botId, String(Math.max(0, Math.floor(n))));
  } catch {
    /* ignore */
  }
}

/* ------------------------------ connect / disconnect ------------------------------ */

export async function connectBot(rawToken: string): Promise<LocalBot> {
  const token = normalizeToken(rawToken);
  if (!isTokenFormat(token)) {
    throw new AppError(
      "BAD_TOKEN_FORMAT",
      "Enter the bot token from @BotFather. It looks like 123456789:AA… (numbers, a colon, then letters).",
    );
  }
  const me = await getMe(token);
  const user = toUserInfo(me);
  const state = loadState();
  const existing = state.bots.find((b) => b.id === user.id);
  let bot: LocalBot;
  if (existing) {
    const tokenChanged = existing.token !== token;
    bot = { id: user.id, token, user, chat: tokenChanged ? null : existing.chat || null };
    if (tokenChanged) {
      try { localStorage.removeItem(OFFSET_PREFIX + user.id); } catch { /* ignore */ }
    }
    state.bots = state.bots.map((b) => (b.id === user.id ? bot : b));
  } else {
    bot = { id: user.id, token, user, chat: null };
    state.bots.push(bot);
  }
  state.active = bot.id;
  saveState(state);
  return bot;
}

export function setActiveBot(id: string): void {
  const state = loadState();
  if (!state.bots.some((b) => b.id === id)) return;
  state.active = id;
  saveState(state);
}

export function setBotChat(id: string, chat: { id: string; title: string } | null): void {
  const state = loadState();
  state.bots = state.bots.map((b) => (b.id === id ? { ...b, chat } : b));
  saveState(state);
}

export function disconnectBot(id: string): void {
  const state = loadState();
  state.bots = state.bots.filter((b) => b.id !== id);
  if (state.active === id) state.active = state.bots.length ? state.bots[0].id : null;
  saveState(state);
  try { localStorage.removeItem(OFFSET_PREFIX + id); } catch { /* ignore */ }
}

/* ------------------------------ reading updates ------------------------------ */

type ThumbLike = { file_id?: string };

function posNum(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function thumbId(v: { thumbnail?: ThumbLike; thumb?: ThumbLike } | undefined): string | null {
  const id = v?.thumbnail?.file_id ?? v?.thumb?.file_id ?? null;
  return id || null;
}

export function chatTitleOf(chat: BotChat): string {
  if (chat?.title) return chat.title;
  if (chat?.username) return `@${chat.username}`;
  const name = [chat?.first_name, chat?.last_name].filter(Boolean).join(" ");
  return name || "Telegram chat";
}

type MsgLike = {
  message_id?: number;
  date?: number;
  chat?: BotChat;
  caption?: string;
  media_group_id?: string;
  photo?: Array<{ file_id?: string; width?: number; height?: number; file_size?: number }>;
  video?: { file_id?: string; width?: number; height?: number; duration?: number; file_name?: string; mime_type?: string; file_size?: number; thumbnail?: ThumbLike; thumb?: ThumbLike };
  animation?: MsgLike["video"];
  video_note?: MsgLike["video"];
  audio?: MsgLike["video"] & { audio?: unknown };
  document?: MsgLike["video"];
};

function extractBotMedia(msg: MsgLike): Omit<LocalBotItem, "chatId" | "chatTitle" | "chatKind" | "chatUsername" | "messageId"> | null {
  const caption = typeof msg.caption === "string" && msg.caption.trim() ? msg.caption.slice(0, 4000) : null;
  const date = typeof msg.date === "number" ? msg.date : 0;
  const groupedId = msg.media_group_id ? String(msg.media_group_id) : null;
  const base = { date, caption, groupedId };

  if (Array.isArray(msg.photo) && msg.photo.length) {
    const sizes = [...msg.photo].sort((a, b) => (a.width || 0) * (a.height || 0) - (b.width || 0) * (b.height || 0));
    const full = sizes[sizes.length - 1];
    if (!full?.file_id) return null;
    const thumb = sizes.find((s) => (s.width || 0) >= 320) ?? full;
    return {
      ...base,
      kind: "photo",
      width: posNum(full.width),
      height: posNum(full.height),
      duration: null,
      size: posNum(full.file_size),
      mime: "image/jpeg",
      fileName: null,
      fileId: full.file_id,
      thumbFileId: thumb.file_id || null,
    };
  }

  const video = msg.video ?? msg.animation ?? msg.video_note;
  if (video?.file_id) {
    return {
      ...base,
      kind: "video",
      width: posNum(video.width),
      height: posNum(video.height),
      duration: posNum(video.duration),
      size: posNum(video.file_size),
      mime: video.mime_type || "video/mp4",
      fileName: video.file_name ? String(video.file_name) : null,
      fileId: video.file_id,
      thumbFileId: thumbId(video),
    };
  }

  const doc = msg.document;
  if (doc?.file_id) {
    const mime = String(doc.mime_type || "").toLowerCase();
    const isImage = mime.startsWith("image/");
    const isVideo = mime.startsWith("video/");
    const name = doc.file_name ? String(doc.file_name) : "";
    const lowerName = name.toLowerCase();
    let kind: MediaKind;
    if (isImage) kind = "photo";
    else if (isVideo) kind = "video";
    else if (mime.startsWith("audio/")) kind = "audio";
    else if (lowerName.endsWith(".apk") || mime.includes("android.package") || mime.includes("apk")) kind = "apk";
    else if (mime.startsWith("application/") || mime.startsWith("text/") || /\.(pdf|docx?|xlsx?|pptx?|txt|zip|rar|7z|json|xml|csv)$/i.test(lowerName)) kind = "document";
    else kind = "other";
    const thumb = thumbId(doc) ?? (isImage ? doc.file_id : null);
    return {
      ...base,
      kind,
      width: null,
      height: null,
      duration: posNum(doc.duration),
      size: posNum(doc.file_size),
      mime: mime || "application/octet-stream",
      fileName: name || null,
      fileId: doc.file_id,
      thumbFileId: thumb || null,
    };
  }

  return null;
}

// Read new bot updates from Telegram and return the media items found.
// The offset is saved only after the updates are handled here.
export async function syncBot(botArg: LocalBot | string, maxRounds = 30): Promise<LocalBotItem[]> {
  const bot = typeof botArg === "string" ? getBot(botArg) : botArg;
  if (!bot) throw new AppError("NOT_CONNECTED", "Connect your bot first.", 401);
  const token = bot.token;
  let offset = loadOffset(bot.id);
  const out: LocalBotItem[] = [];
  for (let round = 0; round < maxRounds; round += 1) {
    const updates = await getUpdates(token, offset);
    if (!updates.length) break;
    let maxUpdateId = -1;
    for (const u of updates) {
      if (typeof u.update_id === "number" && u.update_id > maxUpdateId) maxUpdateId = u.update_id;
      const msg = (u.message ?? u.channel_post ?? u.edited_message ?? u.edited_channel_post) as MsgLike | undefined;
      if (!msg || !msg.chat || typeof msg.message_id !== "number") continue;
      const media = extractBotMedia(msg);
      if (!media) continue;
      out.push({
        ...media,
        chatId: String(msg.chat.id),
        chatTitle: chatTitleOf(msg.chat),
        chatKind: msg.chat.type === "channel" ? "channel" : "group",
        chatUsername: msg.chat.username ?? null,
        messageId: msg.message_id,
      });
    }
    if (maxUpdateId >= 0) {
      offset = maxUpdateId + 1;
      saveOffset(bot.id, offset);
    }
    if (updates.length < 100) break;
  }
  return out;
}

/* ------------------------------ downloading files ------------------------------ */

type BotFile = { file_id?: string; file_size?: number; file_path?: string };

const MAX_BOT_FILE = 20 * 1024 * 1024;

export async function downloadFileById(botArg: LocalBot | string, fileId: string, knownSize?: number | null): Promise<Blob> {
  const bot = typeof botArg === "string" ? getBot(botArg) : botArg;
  if (!bot) throw new AppError("NOT_CONNECTED", "Connect your bot first.", 401);
  const token = bot.token;
  if (knownSize && knownSize > MAX_BOT_FILE) {
    throw new AppError("TOO_BIG", "Telegram will not let a bot download files larger than 20 MB.", 413);
  }
  const file = await call<BotFile>(token, "getFile", { file_id: fileId });
  if (!file?.file_path) throw new AppError("NO_FILE", "Telegram did not return this file. Try again.", 404);
  if (file.file_size && file.file_size > MAX_BOT_FILE) {
    throw new AppError("TOO_BIG", "Telegram will not let a bot download files larger than 20 MB.", 413);
  }
  const safePath = file.file_path.split("/").map((part) => encodeURIComponent(part)).join("/");
  const url = `${API}/file/bot${token}/${safePath}`;
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const res = await withTimeout(180000, (signal) => fetch(url, { method: "GET", signal }));
      if (!res.ok) {
        const code = res.status;
        const err = new AppError("DOWNLOAD_FAILED", botMessage(`Telegram answered with code ${code}.`, code), code || 502);
        if (code >= 500 || code === 429) { lastErr = err; await new Promise((r) => setTimeout(r, 700 * (attempt + 1))); continue; }
        throw err;
      }
      const buf = await res.arrayBuffer();
      if (!buf.byteLength) throw new AppError("EMPTY_FILE", "Telegram returned an empty file.", 502);
      return new Blob([buf]);
    } catch (e) {
      if (e instanceof AppError && e.code !== "NETWORK" && e.code !== "DOWNLOAD_FAILED") throw e;
      lastErr = e;
      await new Promise((r) => setTimeout(r, 700 * (attempt + 1)));
    }
  }
  if (lastErr instanceof AppError) throw lastErr;
  throw new AppError("NETWORK", "The download was interrupted. Check your internet connection and try again.", 503);
}

/* ------------------------------ backup bot (local) ------------------------------ */

export type BackupBot = { token: string; user: UserInfo | null; chat: { id: string; title: string } | null };

export function loadBackupBot(): BackupBot | null {
  try {
    const raw = localStorage.getItem(BACKUP_KEY);
    if (!raw) return null;
    const p = JSON.parse(raw) as Partial<BackupBot>;
    if (!p || typeof p.token !== "string" || !p.token) return null;
    return { token: p.token, user: p.user ?? null, chat: p.chat && typeof p.chat.id === "string" ? p.chat : null };
  } catch {
    return null;
  }
}

export function saveBackupBot(next: BackupBot | null): void {
  try {
    if (!next) localStorage.removeItem(BACKUP_KEY);
    else localStorage.setItem(BACKUP_KEY, JSON.stringify(next));
  } catch {
    /* ignore */
  }
}

export async function verifyBackupBot(token: string): Promise<UserInfo> {
  const me = await getMe(token);
  return toUserInfo(me);
}

export async function getChatInfo(token: string, chatId: string): Promise<{ id: string; title: string }> {
  const chat = await call<BotChat>(token, "getChat", { chat_id: chatId });
  return { id: String(chat.id ?? chatId), title: chatTitleOf(chat) };
}

export type SendProgress = (loaded: number, total: number) => void;

// Upload one form with XMLHttpRequest, so the caller can show upload progress.
// The signal aborts the upload when the user cancels the file.
function uploadForm(url: string, form: FormData, onProgress?: (loaded: number, total: number) => void, signal?: AbortSignal): Promise<BotResponse<unknown>> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("abort"));
      return;
    }
    if (typeof XMLHttpRequest === "undefined") {
      withTimeout(300000, (s) => fetch(url, { method: "POST", body: form, signal: s }))
        .then((res) => res.json().catch(() => ({})))
        .then((data) => resolve(data as BotResponse<unknown>))
        .catch(() => reject(new Error(signal?.aborted ? "abort" : "network")));
      return;
    }
    const xhr = new XMLHttpRequest();
    xhr.open("POST", url);
    xhr.timeout = 300000;
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress?.(e.loaded, e.total);
    };
    const onAbort = () => {
      try {
        xhr.abort();
      } catch {
        /* ignore */
      }
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const cleanup = () => signal?.removeEventListener("abort", onAbort);
    xhr.onload = () => {
      cleanup();
      try {
        resolve(JSON.parse(xhr.responseText || "{}") as BotResponse<unknown>);
      } catch {
        resolve({ ok: false, description: "", error_code: xhr.status } as BotResponse<unknown>);
      }
    };
    xhr.onerror = () => { cleanup(); reject(new Error(signal?.aborted ? "abort" : "network")); };
    xhr.ontimeout = () => { cleanup(); reject(new Error("timeout")); };
    xhr.onabort = () => { cleanup(); reject(new Error("abort")); };
    xhr.send(form);
  });
}

async function sendBotPart(
  token: string,
  chatId: string,
  file: File,
  fileName: string,
  caption: string | undefined,
  onProgress: ((loaded: number, total: number) => void) | undefined,
  allowPhoto: boolean,
  signal?: AbortSignal,
): Promise<{ ok: boolean; error: string }> {
  if (signal?.aborted) return { ok: false, error: "Cancelled." };
  const isImage = allowPhoto && String(file.type || "").toLowerCase().startsWith("image/");
  const method = isImage ? "sendPhoto" : "sendDocument";
  const fieldName = isImage ? "photo" : "document";
  const form = new FormData();
  form.append("chat_id", chatId);
  form.append(fieldName, file, fileName || "file");
  if (caption && caption.trim()) form.append("caption", caption.trim().slice(0, 1024));
  try {
    const data = await uploadForm(`${API}/bot${token}/${method}`, form, onProgress, signal);
    if (!data || data.ok !== true) {
      return { ok: false, error: botMessage(data?.description || "", data?.error_code ?? 0) };
    }
    return { ok: true, error: "" };
  } catch (e) {
    if (signal?.aborted || (e instanceof Error && e.message === "abort")) return { ok: false, error: "Cancelled." };
    return { ok: false, error: "Cannot reach Telegram. Check your internet connection and try again." };
  }
}

// Send one backup file to a Telegram chat through the bot, straight from this browser.
// Files larger than BOT_PART_SIZE are split into parts. Each part is a document with a caption marker.
// The signal cancels this file only.
export async function sendBackupFile(
  token: string,
  chatId: string,
  file: File,
  caption?: string,
  onProgress?: SendProgress,
  signal?: AbortSignal,
  resumeKey?: string,
  readSlice?: (offset: number, length: number) => Promise<Uint8Array>,
  explicitSize?: number,
): Promise<{ ok: boolean; error: string }> {
  const total = typeof explicitSize === "number" && explicitSize >= 0 ? explicitSize : file.size;
  const rKey = resumeKey || null;
  let rec: backupResume.ResumeRecord | null = rKey ? backupResume.readResume(rKey) : null;
  if (rec && !backupResume.matchesResume(rec, "bot", chatId, null)) rec = null;
  if (total <= BOT_PART_SIZE) {
    onProgress?.(0, total);
    let uploadFile = file;
    if (readSlice && file.size === 0 && total > 0) {
      const data = await readSlice(0, total);
      uploadFile = new File([data as BlobPart], file.name || "file", { type: file.type || guessMimeFromName(file.name || "file") });
    }
    const res = await sendBotPart(token, chatId, uploadFile, uploadFile.name || "file", caption, (loaded) => onProgress?.(loaded, total), true, signal);
    if (res.ok) {
      onProgress?.(total, total);
      if (rKey) backupResume.clearResume(rKey);
    }
    return res;
  }
  const displayName = (caption && caption.trim()) || file.name || "file";
  const mime = file.type || guessMimeFromName(displayName);
  const count = Math.ceil(total / BOT_PART_SIZE);
  const savedSplit = rec && rec.split;
  if (
    rec &&
    savedSplit &&
    savedSplit.count === count &&
    savedSplit.totalSize === total &&
    savedSplit.partSize === BOT_PART_SIZE &&
    savedSplit.name === displayName &&
    savedSplit.mime === mime
  ) {
    rec.fileName = displayName;
    rec.totalSize = total;
  } else {
    const group = newSplitGroup();
    rec = {
      version: 1,
      updatedAt: Date.now(),
      mode: "bot",
      chatId,
      accountId: null,
      fileName: displayName,
      totalSize: total,
      uploadedBytes: 0,
      split: { group, count, totalSize: total, partSize: BOT_PART_SIZE, mime, name: displayName },
      partsDone: 0,
      upload: null,
    };
    if (rKey) backupResume.writeResume(rKey, rec);
  }
  const group = rec.split!.group;
  const startPart = Math.max(0, Math.min(count, rec.partsDone || 0));
  onProgress?.(Math.min(total, startPart * BOT_PART_SIZE), total);
  for (let i = startPart; i < count; i += 1) {
    if (signal?.aborted) return { ok: false, error: "Cancelled." };
    const start = i * BOT_PART_SIZE;
    const end = Math.min(total, start + BOT_PART_SIZE);
    const partLen = end - start;
    const partName = partFileName(displayName, i, count);
    let part: File;
    if (readSlice) {
      const pieceParts: BlobPart[] = [];
      const SUB = 512 * 1024;
      let lastYield = Date.now();
      for (let off = 0; off < partLen; off += SUB) {
        if (signal?.aborted) return { ok: false, error: "Cancelled." };
        const chunk = await readSlice(start + off, Math.min(SUB, partLen - off));
        pieceParts.push(chunk as BlobPart);
        if (Date.now() - lastYield >= 16) {
          lastYield = Date.now();
          await new Promise((r) => setTimeout(r, 0));
        }
      }
      part = new File(pieceParts, partName, { type: mime });
    } else {
      part = new File([file.slice(start, end)], partName, { type: mime });
    }
    const marker = makeSplitCaption({ group, index: i, count, totalSize: total, partSize: BOT_PART_SIZE, mime, name: displayName });
    const res = await sendBotPart(token, chatId, part, partName, marker, (loaded) => onProgress?.(start + loaded, total), false, signal);
    if (!res.ok) return { ok: false, error: signal?.aborted ? "Cancelled." : `Part ${i + 1} of ${count}: ${res.error}` };
    rec.partsDone = i + 1;
    if (rKey) backupResume.writeResume(rKey, rec);
    onProgress?.(end, total);
  }
  if (rKey) backupResume.clearResume(rKey);
  return { ok: true, error: "" };
}

export { botIdOf };
