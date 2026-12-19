// Talks to the Telegram Bot API over HTTPS. Only a bot token is needed.
import { AppError, botErrorText } from "./errors";
import type { MediaKind, UserInfo } from "./types";

const API = "https://api.telegram.org";
const SETTINGS_KEY = "cg.bot.v1";
const OFFSET_KEY = "cg.bot.offset.v1";

export type BotSettings = {
  token: string;
  bot: UserInfo | null;
  chat: { id: string; title: string } | null;
};

export function loadSettings(): BotSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return { token: "", bot: null, chat: null };
    const p = JSON.parse(raw) as Partial<BotSettings>;
    return {
      token: typeof p.token === "string" ? p.token : "",
      bot: p.bot ?? null,
      chat: p.chat && typeof p.chat.id === "string" ? p.chat : null,
    };
  } catch {
    return { token: "", bot: null, chat: null };
  }
}

export function saveSettings(next: BotSettings): void {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(next));
  } catch {
    /* ignore */
  }
}

export function loadOffset(): number {
  try {
    return Math.max(0, Math.floor(Number(localStorage.getItem(OFFSET_KEY) || "0") || 0));
  } catch {
    return 0;
  }
}

export function saveOffset(n: number): void {
  try {
    localStorage.setItem(OFFSET_KEY, String(Math.max(0, Math.floor(n))));
  } catch {
    /* ignore */
  }
}

export function clearOffset(): void {
  try {
    localStorage.removeItem(OFFSET_KEY);
  } catch {
    /* ignore */
  }
}

export function normalizeToken(raw: string): string {
  return String(raw ?? "")
    .trim()
    .replace(/^bot(?=\d)/i, "");
}

export function isTokenFormat(token: string): boolean {
  return /^\d{3,}:[A-Za-z0-9_-]{20,}$/.test(token);
}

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

type ThumbLike = { file_id?: string };

type VideoLike = {
  file_id?: string;
  width?: number;
  height?: number;
  duration?: number;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
  thumbnail?: ThumbLike;
  thumb?: ThumbLike;
};

type PhotoLike = { file_id?: string; width?: number; height?: number; file_size?: number };

export type BotMessage = {
  message_id: number;
  date?: number;
  chat?: BotChat;
  caption?: string;
  media_group_id?: string;
  photo?: PhotoLike[];
  video?: VideoLike;
  animation?: VideoLike;
  video_note?: VideoLike;
  document?: VideoLike;
};

export type BotUpdate = {
  update_id: number;
  message?: BotMessage;
  channel_post?: BotMessage;
  edited_message?: BotMessage;
  edited_channel_post?: BotMessage;
};

type BotResponse<T> = { ok: boolean; result?: T; error_code?: number; description?: string };

async function withTimeout<T>(ms: number, work: (signal: AbortSignal | undefined) => Promise<T>): Promise<T> {
  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), ms) : null;
  try {
    return await work(ctrl?.signal);
  } finally {
    if (timer) clearTimeout(timer);
  }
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
    const description = data?.description || "";
    const errorCode = data?.error_code ?? res.status;
    const code = errorCode === 401 ? "BAD_TOKEN" : errorCode === 409 ? "WEBHOOK" : "BOT_API";
    throw new AppError(code, botErrorText(description, errorCode), res.status || 502);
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

export async function getUpdates(token: string, offset: number): Promise<BotUpdate[]> {
  const result = await call<BotUpdate[]>(token, "getUpdates", {
    offset,
    limit: 100,
    timeout: 0,
    allowed_updates: ["message", "channel_post", "edited_message", "edited_channel_post"],
  });
  return Array.isArray(result) ? result : [];
}

export type BotFile = { file_id?: string; file_size?: number; file_path?: string };

export async function getFile(token: string, fileId: string): Promise<BotFile> {
  return call<BotFile>(token, "getFile", { file_id: fileId });
}

// The Android shell gives the page a native HTTP downloader (window.AndroidGallery.httpOpen/httpRead/httpClose).
// It uses the phone's own network stack, so WebView browser rules (CORS, fetch errors) cannot stop a download.
type DownloadBridge = {
  httpOpen?: (url: string) => string;
  httpRead?: (id: string) => string;
  httpClose?: (id: string) => void;
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isAbortError(e: unknown): boolean {
  return e instanceof Error && (e.name === "AbortError" || /abort/i.test(e.message));
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

function errorFromBody(status: number, body: string): AppError {
  let description = "";
  let errorCode = status;
  try {
    const j = JSON.parse(body) as BotResponse<unknown>;
    description = j?.description || "";
    errorCode = j?.error_code ?? errorCode;
  } catch {
    /* not JSON */
  }
  const code = errorCode === 401 ? "BAD_TOKEN" : "DOWNLOAD_FAILED";
  return new AppError(code, botErrorText(description || `Telegram answered with code ${status}.`, errorCode), status || 502);
}

async function downloadViaBridge(bridge: Required<DownloadBridge>, url: string): Promise<Uint8Array> {
  const opened = bridge.httpOpen(url);
  const openParts = opened ? opened.split(":") : [];
  const id = openParts[1] || "";
  const status = Number(openParts[2] || "0") || 0;
  if (!opened.startsWith("OK:") || !id) {
    throw new AppError("NETWORK", "The download was interrupted. Check your internet connection and try again.", 503);
  }

  const chunks: Uint8Array[] = [];
  let total = 0;
  let readError = false;
  try {
    for (;;) {
      const b64 = bridge.httpRead(id);
      if (!b64) break;
      if (b64.startsWith("ERR:")) {
        readError = true;
        break;
      }
      const part = base64ToBytes(b64);
      chunks.push(part);
      total += part.length;
    }
  } finally {
    try {
      bridge.httpClose(id);
    } catch {
      /* ignore */
    }
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const part of chunks) {
    merged.set(part, offset);
    offset += part.length;
  }

  if (status < 200 || status >= 300) {
    throw errorFromBody(status, new TextDecoder().decode(merged));
  }
  if (readError) {
    throw new AppError("NETWORK", "The download was interrupted. Check your internet connection and try again.", 503);
  }
  return merged;
}

async function downloadViaFetch(url: string): Promise<Uint8Array> {
  let res: Response;
  try {
    res = await withTimeout(180000, (signal) => fetch(url, { method: "GET", signal }));
  } catch (e) {
    if (isAbortError(e)) {
      throw new AppError("TIMEOUT", "The download took too long. Check your internet connection and try again.", 504);
    }
    throw new AppError("NETWORK", "The download was interrupted. Check your internet connection and try again.", 503);
  }
  if (!res.ok) {
    let body = "";
    try {
      body = await res.text();
    } catch {
      /* ignore */
    }
    throw errorFromBody(res.status, body);
  }
  try {
    return new Uint8Array(await res.arrayBuffer());
  } catch {
    throw new AppError("DOWNLOAD_FAILED", "The download was interrupted. Try again.", 502);
  }
}

export async function downloadBytes(token: string, filePath: string): Promise<Uint8Array> {
  // Encode each path part so spaces or special characters in a file name cannot break the URL.
  const safePath = filePath
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/");
  const url = `${API}/file/bot${token}/${safePath}`;
  const bridge = (window as unknown as { AndroidGallery?: DownloadBridge }).AndroidGallery;
  const useBridge = Boolean(bridge && bridge.httpOpen && bridge.httpRead && bridge.httpClose);

  for (let attempt = 0; ; attempt += 1) {
    try {
      return useBridge && bridge
        ? await downloadViaBridge(bridge as Required<DownloadBridge>, url)
        : await downloadViaFetch(url);
    } catch (e) {
      // Retry network errors, rate limits and Telegram server errors. Other errors will not change on a retry.
      const retryable =
        e instanceof AppError &&
        (e.code === "NETWORK" || (e.code === "DOWNLOAD_FAILED" && (e.status >= 500 || e.status === 429)));
      if (!retryable || attempt === 2) throw e;
      await sleep(700 * (attempt + 1));
    }
  }
}

export function chatTitleOf(chat: BotChat): string {
  if (chat.title) return chat.title;
  if (chat.username) return `@${chat.username}`;
  const name = [chat.first_name, chat.last_name].filter(Boolean).join(" ");
  return name || "Telegram chat";
}

export type ExtractedMedia = {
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

function posNum(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function thumbId(v: { thumbnail?: ThumbLike; thumb?: ThumbLike } | undefined): string | null {
  const id = v?.thumbnail?.file_id ?? v?.thumb?.file_id ?? null;
  return id || null;
}

export function extractBotMedia(msg: BotMessage): ExtractedMedia | null {
  const caption = typeof msg.caption === "string" && msg.caption.trim() ? msg.caption.slice(0, 4000) : null;
  const date = typeof msg.date === "number" ? msg.date : 0;
  const groupedId = msg.media_group_id ? String(msg.media_group_id) : null;
  const base = { date, caption, groupedId };

  if (Array.isArray(msg.photo) && msg.photo.length) {
    const sizes = [...msg.photo].sort(
      (a, b) => (a.width || 0) * (a.height || 0) - (b.width || 0) * (b.height || 0),
    );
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
    if (!isImage && !isVideo) return null;
    const thumb = thumbId(doc) ?? (isImage ? doc.file_id : null);
    return {
      ...base,
      kind: isImage ? "photo" : "video",
      width: null,
      height: null,
      duration: null,
      size: posNum(doc.file_size),
      mime,
      fileName: doc.file_name ? String(doc.file_name) : null,
      fileId: doc.file_id,
      thumbFileId: thumb,
    };
  }

  return null;
}
