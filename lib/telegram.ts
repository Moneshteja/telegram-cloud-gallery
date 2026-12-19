import { randomUUID } from "node:crypto";
import { closeSync as fsCloseSync, openSync as fsOpenSync, writeSync as fsWriteSync } from "node:fs";
import { Api, TelegramClient } from "telegram";
import { StringSession } from "telegram/sessions";
import { computeCheck } from "telegram/Password";
import * as utils from "telegram/Utils";
import { deleteSetting, getSetting, setSetting } from "./db";
import { AppError, errorCode, isAuthError, tgErrorText } from "./errors";
import type { ChatInfo, MediaKind, UserInfo } from "./types";

type PendingLogin = {
  flowId: string;
  client: TelegramClient;
  apiId: number;
  apiHash: string;
  phone: string;
  phoneCodeHash: string;
};

type TGState = {
  client?: TelegramClient;
  clientKey?: string;
  pending?: PendingLogin;
};

const g = globalThis as unknown as { __tgState?: TGState };
const state: TGState = g.__tgState ?? (g.__tgState = {});

function clientOptions() {
  return {
    connectionRetries: 5,
    useWSS: true,
    deviceModel: "Cloud Gallery",
    systemVersion: "1.0",
    appVersion: "1.0",
  };
}

function sessionKey(apiId: number, session: string): string {
  return `${apiId}:${session}`;
}

function normalizePhone(raw: string): string {
  const trimmed = raw.trim();
  const digits = trimmed.replace(/\D/g, "");
  if (!digits) return "";
  if (trimmed.startsWith("00")) return `+${digits.slice(2)}`;
  return `+${digits}`;
}

function getUserInfo(): UserInfo | null {
  try {
    const raw = getSetting("user");
    return raw ? (JSON.parse(raw) as UserInfo) : null;
  } catch {
    return null;
  }
}

function hasSession(): boolean {
  return Boolean(getSetting("session"));
}

export async function getConnectedClient(): Promise<TelegramClient> {
  const apiId = Number(getSetting("api_id") || 0);
  const apiHash = getSetting("api_hash") || "";
  const session = getSetting("session") || "";
  if (!apiId || !apiHash || !session) {
    throw new AppError("NOT_CONNECTED", "Connect your Telegram account first.", 401);
  }
  const key = sessionKey(apiId, session);
  if (state.client && state.clientKey === key) {
    if (!state.client.connected) await state.client.connect();
    return state.client;
  }
  const client = new TelegramClient(new StringSession(session), apiId, apiHash, clientOptions());
  await client.connect();
  state.client = client;
  state.clientKey = key;
  return client;
}

export async function getConnectionInfo(): Promise<{ connected: boolean; user: UserInfo | null; error?: string }> {
  if (!hasSession()) return { connected: false, user: null };
  try {
    const client = await getConnectedClient();
    // getMe() calls Telegram, so a revoked session is detected here.
    const me = await client.getMe(false);
    let user = getUserInfo();
    if (!user) {
      user = {
        id: me.id.toString(),
        name: [me.firstName, me.lastName].filter(Boolean).join(" ") || "Telegram user",
        username: me.username ?? null,
      };
      setSetting("user", JSON.stringify(user));
    }
    return { connected: true, user };
  } catch (e) {
    // Only clear the session when Telegram rejects it, not on a network error.
    if (isAuthError(e)) await clearSession();
    return { connected: false, user: null, error: tgErrorText(e) };
  }
}

async function clearSession(): Promise<void> {
  const client = state.client;
  state.client = undefined;
  state.clientKey = undefined;
  if (client) {
    try {
      await client.disconnect();
    } catch {
      /* ignore */
    }
  }
  deleteSetting("session");
  deleteSetting("user");
  deleteSetting("chat");
}

async function finishLogin(pending: PendingLogin, user: Api.User): Promise<LoginResult> {
  // StringSession.save() returns the session string at runtime, but the abstract type says void.
  const session = pending.client.session.save() as unknown as string;
  const info: UserInfo = {
    id: user.id.toString(),
    name: [user.firstName, user.lastName].filter(Boolean).join(" ") || "Telegram user",
    username: user.username ?? null,
  };
  setSetting("api_id", String(pending.apiId));
  setSetting("api_hash", pending.apiHash);
  setSetting("session", session);
  setSetting("user", JSON.stringify(info));
  state.client = pending.client;
  state.clientKey = sessionKey(pending.apiId, session);
  state.pending = undefined;
  return { status: "ok", user: info };
}

export type LoginResult =
  | { status: "ok"; user: UserInfo }
  | { status: "password_needed"; hint: string | null };

export async function startLogin(rawApiId: unknown, rawApiHash: unknown, rawPhone: unknown): Promise<{ flowId: string }> {
  const apiId = Number(rawApiId);
  const apiHash = String(rawApiHash ?? "").trim();
  const phone = normalizePhone(String(rawPhone ?? ""));

  if (!Number.isInteger(apiId) || apiId <= 0) {
    throw new AppError("BAD_API_ID", "API ID must be the number from my.telegram.org.");
  }
  if (!/^[a-f0-9]{32}$/i.test(apiHash)) {
    throw new AppError("BAD_API_HASH", "API hash must be the 32-character value from my.telegram.org.");
  }
  const digitCount = phone.replace(/\D/g, "").length;
  if (digitCount < 7 || digitCount > 15) {
    throw new AppError("BAD_PHONE", "Enter your phone number with the country code, for example +14155550123.");
  }

  if (state.pending?.client) {
    try {
      await state.pending.client.disconnect();
    } catch {
      /* ignore */
    }
  }
  state.pending = undefined;

  const client = new TelegramClient(new StringSession(""), apiId, apiHash, clientOptions());
  await client.connect();
  try {
    const sent = await client.sendCode({ apiId, apiHash }, phone);
    if (typeof sent.phoneCodeHash !== "string" || !sent.phoneCodeHash) {
      throw new AppError("CODE_SEND_FAILED", "Telegram did not return a login code. Try again.");
    }
    const flowId = randomUUID();
    state.pending = { flowId, client, apiId, apiHash, phone, phoneCodeHash: sent.phoneCodeHash };
    return { flowId };
  } catch (e) {
    try {
      await client.disconnect();
    } catch {
      /* ignore */
    }
    if (e instanceof AppError) throw e;
    throw new AppError("LOGIN_FAILED", tgErrorText(e), 400);
  }
}

export async function completeCode(flowIdRaw: unknown, codeRaw: unknown): Promise<LoginResult> {
  const flowId = String(flowIdRaw ?? "");
  const pending = state.pending;
  if (!pending || pending.flowId !== flowId) {
    throw new AppError("LOGIN_EXPIRED", "This login attempt expired. Start again.", 400);
  }
  const code = String(codeRaw ?? "").replace(/\s+/g, "");
  if (!/^\d{4,8}$/.test(code)) {
    throw new AppError("BAD_CODE", "Enter the numeric login code Telegram sent you.");
  }

  try {
    const result = await pending.client.invoke(
      new Api.auth.SignIn({ phoneNumber: pending.phone, phoneCodeHash: pending.phoneCodeHash, phoneCode: code }),
    );
    if (result instanceof Api.auth.AuthorizationSignUpRequired) {
      throw new AppError("NO_ACCOUNT", "This phone number has no Telegram account. Sign in to Telegram on your phone first.", 400);
    }
    const user = (result as Api.auth.Authorization).user;
    if (!(user instanceof Api.User)) {
      throw new AppError("LOGIN_FAILED", "Telegram did not return your account. Try again.", 400);
    }
    return await finishLogin(pending, user);
  } catch (e) {
    if (e instanceof AppError) throw e;
    if (errorCode(e) === "SESSION_PASSWORD_NEEDED") {
      let hint: string | null = null;
      try {
        const pwd = await pending.client.invoke(new Api.account.GetPassword());
        hint = pwd.hint || null;
      } catch {
        /* ignore hint errors */
      }
      return { status: "password_needed", hint };
    }
    throw new AppError("LOGIN_FAILED", tgErrorText(e), 400);
  }
}

export async function completePassword(flowIdRaw: unknown, passwordRaw: unknown): Promise<LoginResult> {
  const flowId = String(flowIdRaw ?? "");
  const pending = state.pending;
  if (!pending || pending.flowId !== flowId) {
    throw new AppError("LOGIN_EXPIRED", "This login attempt expired. Start again.", 400);
  }
  const password = String(passwordRaw ?? "");
  if (!password) throw new AppError("BAD_PASSWORD", "Enter your 2-step verification password.");

  try {
    const pwd = await pending.client.invoke(new Api.account.GetPassword());
    const check = await computeCheck(pwd, password);
    const result = await pending.client.invoke(new Api.auth.CheckPassword({ password: check }));
    const user = (result as Api.auth.Authorization).user;
    if (!(user instanceof Api.User)) {
      throw new AppError("LOGIN_FAILED", "Telegram did not return your account. Try again.", 400);
    }
    return await finishLogin(pending, user);
  } catch (e) {
    if (e instanceof AppError) throw e;
    throw new AppError("LOGIN_FAILED", tgErrorText(e), 400);
  }
}

export async function logout(): Promise<void> {
  const pending = state.pending;
  state.pending = undefined;
  if (pending?.client) {
    try {
      await pending.client.disconnect();
    } catch {
      /* ignore */
    }
  }
  await clearSession();
  deleteSetting("sync_state");
}

export async function listChats(): Promise<ChatInfo[]> {
  const client = await getConnectedClient();
  const dialogs = await client.getDialogs({ limit: 300 });
  const chats: ChatInfo[] = [];
  for (const d of dialogs) {
    const entity = d.entity as (Record<string, unknown> & { id: unknown; username?: string }) | undefined;
    if (!entity || !(d.isGroup || d.isChannel)) continue;
    let id = "";
    try {
      id = utils.getPeerId(entity as never);
    } catch {
      continue;
    }
    chats.push({
      id,
      title: d.title || "Untitled chat",
      kind: entity.broadcast ? "channel" : "group",
      username: entity.username ?? null,
      members: typeof entity.participantsCount === "number" ? entity.participantsCount : null,
    });
  }
  return chats;
}

function toNumberOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = Number(typeof value === "object" ? String(value) : value);
  return Number.isFinite(n) ? n : null;
}

export type ExtractedMedia = {
  groupedId: string | null;
  kind: MediaKind;
  date: number;
  caption: string | null;
  mime: string | null;
  fileName: string | null;
  size: number | null;
  width: number | null;
  height: number | null;
  duration: number | null;
};

function largestPhotoDims(photo: Api.Photo): { width: number | null; height: number | null; size: number | null } {
  let width = 0;
  let height = 0;
  let size = 0;
  for (const s of photo.sizes || []) {
    if (s instanceof Api.PhotoSize || s instanceof Api.PhotoSizeProgressive) {
      const w = toNumberOrNull(s.w) ?? 0;
      const h = toNumberOrNull(s.h) ?? 0;
      if (w * h > width * height) {
        width = w;
        height = h;
        size = s instanceof Api.PhotoSize ? toNumberOrNull(s.size) ?? 0 : Math.max(...(s.sizes || [0]));
      }
    }
  }
  return { width: width || null, height: height || null, size: size || null };
}

export function extractMedia(msg: Api.Message): ExtractedMedia | null {
  const media = msg.media;
  if (!media) return null;
  const caption = msg.message ? msg.message.slice(0, 4000) : null;
  const groupedId = msg.groupedId ? msg.groupedId.toString() : null;
  const date = toNumberOrNull(msg.date) ?? 0;

  if (media instanceof Api.MessageMediaPhoto && media.photo instanceof Api.Photo) {
    const dims = largestPhotoDims(media.photo);
    return {
      groupedId,
      kind: "photo",
      date,
      caption,
      mime: "image/jpeg",
      fileName: null,
      size: dims.size,
      width: dims.width,
      height: dims.height,
      duration: null,
    };
  }

  if (media instanceof Api.MessageMediaDocument && media.document instanceof Api.Document) {
    const doc = media.document;
    const attrs = doc.attributes || [];
    if (attrs.some((a) => a instanceof Api.DocumentAttributeSticker)) return null;
    const videoAttr = attrs.find((a) => a instanceof Api.DocumentAttributeVideo) as
      | Api.DocumentAttributeVideo
      | undefined;
    const mime = doc.mimeType || "";
    if (!videoAttr && !mime.toLowerCase().startsWith("video/")) return null;
    const nameAttr = attrs.find((a) => a instanceof Api.DocumentAttributeFilename) as
      | Api.DocumentAttributeFilename
      | undefined;
    return {
      groupedId,
      kind: "video",
      date,
      caption,
      mime: mime || "video/mp4",
      fileName: nameAttr?.fileName ? String(nameAttr.fileName) : null,
      size: toNumberOrNull(doc.size),
      width: videoAttr ? toNumberOrNull(videoAttr.w) : null,
      height: videoAttr ? toNumberOrNull(videoAttr.h) : null,
      duration: videoAttr ? toNumberOrNull(videoAttr.duration) : null,
    };
  }

  return null;
}

type Thumb = Api.PhotoSize | Api.PhotoSizeProgressive | Api.PhotoCachedSize | Api.PhotoStrippedSize;

function isThumb(t: unknown): t is Thumb {
  return (
    t instanceof Api.PhotoSize ||
    t instanceof Api.PhotoSizeProgressive ||
    t instanceof Api.PhotoCachedSize ||
    t instanceof Api.PhotoStrippedSize
  );
}

/**
 * Choose a thumbnail for GramJS `downloadMedia(message, { thumb })`.
 * Pass the size type string when it exists, or the size object itself.
 */
function chooseThumb(thumbs: unknown[], targetWidth = 320): Thumb | string | undefined {
  const usable = thumbs.filter(isThumb);
  const sized = usable
    .filter((t): t is Thumb & { w: number } => "w" in t && t.w > 0)
    .sort((a, b) => a.w - b.w);
  let chosen: Thumb | undefined;
  if (sized.length) {
    chosen = sized.find((t) => t.w >= targetWidth) ?? sized[sized.length - 1];
  } else {
    chosen = usable[usable.length - 1];
  }
  if (!chosen) return undefined;
  return "type" in chosen && chosen.type ? chosen.type : chosen;
}

/** Resolve a stored chat id. After a restart the entity cache is empty, so load the dialogs first. */
export async function resolveChat(client: TelegramClient, chatId: string) {
  try {
    return await client.getEntity(chatId);
  } catch {
    await client.getDialogs({ limit: 300 });
    return await client.getEntity(chatId);
  }
}

export async function fetchMessage(chatId: string, messageId: number): Promise<Api.Message | null> {
  const client = await getConnectedClient();
  const msgs = await client.getMessages(await resolveChat(client, chatId), { ids: [messageId] });
  const msg = msgs[0];
  return msg instanceof Api.Message ? msg : null;
}

export async function downloadThumb(msg: Api.Message, targetWidth = 320): Promise<Buffer | null> {
  const client = await getConnectedClient();
  const media = msg.media;
  let thumbs: unknown[];
  if (media instanceof Api.MessageMediaPhoto && media.photo instanceof Api.Photo) {
    thumbs = media.photo.sizes || [];
  } else if (media instanceof Api.MessageMediaDocument && media.document instanceof Api.Document) {
    thumbs = media.document.thumbs || [];
  } else {
    return null;
  }
  const thumb = chooseThumb(thumbs, targetWidth);
  if (!thumb) return null;
  const res = await client.downloadMedia(msg, { thumb: thumb as unknown as Api.TypePhotoSize });
  if (!res || typeof res === "string") return null;
  const buffer = Buffer.isBuffer(res) ? res : Buffer.from(res);
  if (buffer.length < 64) return null;
  return buffer;
}

/** Write a full media file to disk with a synchronous writer, so it is complete when the promise resolves. */
export async function downloadFullToFile(msg: Api.Message, tmpPath: string): Promise<void> {
  const client = await getConnectedClient();
  await client.downloadMedia(msg, { outputFile: createFileWriter(tmpPath) as never });
}

function createFileWriter(tmpPath: string) {
  let fd: number | null = null;
  return {
    write(chunk: Buffer) {
      const desc = fd ?? (fd = fsOpenSync(tmpPath, "w"));
      fsWriteSync(desc, chunk);
      return true;
    },
    close() {
      if (fd !== null) {
        fsCloseSync(fd);
        fd = null;
      }
    },
  };
}
