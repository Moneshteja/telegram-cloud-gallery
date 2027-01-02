import { TelegramClient, Api, helpers, utils } from "teleproto";
import { StringSession } from "teleproto/sessions";
import { FileUploader } from "teleproto/client/files/FileUploader";
import { rememberUpload } from "teleproto/client/files/uploadRegistry";
import { Buffer } from "teleproto/platform/index";
import { getAuthToken, loadTgAccounts, saveTgAccounts, type TgAccountPayload } from "./api";
import { AppError } from "./errors";
import * as localBot from "./localBot";
import type { Backend, ChatInfo, IndexStatus, MediaItem, StatusResponse, UserInfo, YearCount } from "./types";
import { MEDIA_PAGE_SIZE } from "./types";
import { ACCOUNT_PART_SIZE, guessMimeFromName, kindForSplitName, makeSplitCaption, newSplitGroup, parseSplitCaption, partFileName, type SplitMarker } from "./split";
import * as backupResume from "./backupResume";
import bigInt from "big-integer";

const API_ID = 1025907;
const API_HASH = "452b0359b988148995f22ff0f4229750";
const ACCOUNTS_KEY = "cg_tg_accounts";
const LEGACY_SESSION_KEY = "cg_tg_session";
const LEGACY_CHAT_KEY = "cg_tg_chat";
const PAGE_SIZE = MEDIA_PAGE_SIZE;
const DB_NAME = "cloud-gallery-account";
const DB_VERSION = 3;

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new AppError("TIMEOUT", message, 408)), ms);
    promise.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}

type SyncState = { key: string; accountId: string; chatId: string; nextOffset: number; done: boolean; topId: number };

type Account = {
  id: string;
  session: string;
  user: UserInfo | null;
  selectedChatIds: string[];
  serverSync: boolean;
  client: TelegramClient | null;
  me: any;
  loginClient: TelegramClient | null;
  loginPhone: string;
  loginHash: string;
  needsPassword: boolean;
  passwordHint: string;
};

type SavedAccount = { id: string; session: string; user: UserInfo | null; selectedChatIds: string[]; serverSync?: boolean };

const accounts = new Map<string, Account>();
const accountOrder: string[] = [];

function loadAccountsFromStorage(): void {
  try {
    const raw = localStorage.getItem(ACCOUNTS_KEY);
    if (raw) {
      const arr = JSON.parse(raw) as SavedAccount[];
      if (Array.isArray(arr)) {
        for (const a of arr) {
          if (!a || typeof a.id !== "string") continue;
          accounts.set(a.id, {
            id: a.id,
            session: a.session || "",
            user: a.user || null,
            selectedChatIds: Array.isArray(a.selectedChatIds) ? a.selectedChatIds : [],
            serverSync: false,
            client: null,
            me: null,
            loginClient: null,
            loginPhone: "",
            loginHash: "",
            needsPassword: false,
            passwordHint: "",
          });
          if (!accountOrder.includes(a.id)) accountOrder.push(a.id);
        }
        return;
      }
    }
  } catch {
    /* ignore */
  }
  const legacy = localStorage.getItem(LEGACY_SESSION_KEY);
  if (legacy) {
    const id = "legacy";
    accounts.set(id, {
      id,
      session: legacy,
      user: null,
      selectedChatIds: [],
      serverSync: false,
      client: null,
      me: null,
      loginClient: null,
      loginPhone: "",
      loginHash: "",
      needsPassword: false,
      passwordHint: "",
    });
    const legacyChat = localStorage.getItem(LEGACY_CHAT_KEY);
    if (legacyChat) accounts.get(id)!.selectedChatIds = [legacyChat];
    accountOrder.push(id);
    saveAccountsToStorage();
    localStorage.removeItem(LEGACY_SESSION_KEY);
    localStorage.removeItem(LEGACY_CHAT_KEY);
  }
}

function saveAccountsToStorage(pushToServer = true): void {
  try {
    const arr: SavedAccount[] = accountOrder
      .map((id) => accounts.get(id))
      .filter((a): a is Account => Boolean(a))
      .map((a) => ({ id: a.id, session: a.session, user: a.user, selectedChatIds: a.selectedChatIds, serverSync: a.serverSync }));
    localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(arr));
  } catch {
    /* ignore */
  }
  if (pushToServer) scheduleServerPush();
}

/* ------------------------------ server sync ------------------------------ */
// Telegram accounts are saved on the server for the signed-in site account, so the
// same Telegram accounts show up on every device. Bots stay in this browser only.
let serverSyncActive = false;
let serverPushTimer: ReturnType<typeof setTimeout> | null = null;
let serverPushRunning = false;
let serverPushAgain = false;
// Last payload sent to the server. The same payload is not sent again, so a
// reconnect or a page load with no changes does not write a database row.
let lastPushedAccountsJson: string | null = null;

function isSyncableAccount(acc: Account | undefined): acc is Account {
  return Boolean(acc && acc.session && !String(acc.id).startsWith("pending:") && !acc.loginClient);
}

function serverAccountsPayload(): TgAccountPayload[] {
  return accountOrder
    .map((id) => accounts.get(id))
    .filter(isSyncableAccount)
    .map((a) => ({ id: a.id, session: a.session, user: a.user, selectedChatIds: a.selectedChatIds }));
}

function scheduleServerPush(delay = 800): void {
  if (!serverSyncActive || !getAuthToken()) return;
  if (serverPushTimer !== null) clearTimeout(serverPushTimer);
  serverPushTimer = setTimeout(() => {
    serverPushTimer = null;
    void pushAccountsToServer();
  }, delay);
}

async function pushAccountsToServer(): Promise<void> {
  if (!serverSyncActive || !getAuthToken()) return;
  if (serverPushRunning) { serverPushAgain = true; return; }
  serverPushRunning = true;
  try {
    const payload = serverAccountsPayload();
    const payloadJson = JSON.stringify(payload);
    if (payloadJson !== lastPushedAccountsJson) {
      await saveTgAccounts(payload);
      lastPushedAccountsJson = payloadJson;
    }
    for (const a of accounts.values()) {
      if (isSyncableAccount(a)) a.serverSync = true;
    }
    // Store the synced flag locally without starting another push.
    saveAccountsToStorage(false);
  } catch {
    /* Offline or signed out: the next change or the next page load tries again. */
  } finally {
    serverPushRunning = false;
    if (serverPushAgain) {
      serverPushAgain = false;
      scheduleServerPush(300);
    }
  }
}

// Load the Telegram accounts saved for this site account and merge them with the
// accounts in this browser. Must be called after sign-in, before the first status load.
async function loadAccountsFromServer(): Promise<void> {
  serverSyncActive = false;
  let remote: TgAccountPayload[];
  try {
    remote = await loadTgAccounts();
  } catch {
    // Server not reachable (or an older server): keep working with local accounts.
    return;
  }
  serverSyncActive = true;
  let changed = false;
  const kept = new Set<string>();
  for (const r of remote) {
    if (!r || !r.id || !r.session) continue;
    kept.add(String(r.id));
    const existing = accounts.get(String(r.id));
    if (existing) {
      if (existing.session !== r.session) {
        if (existing.client) { try { existing.client.disconnect(); } catch { /* ignore */ } existing.client = null; }
        existing.session = r.session;
        existing.me = null;
        changed = true;
      }
      existing.user = r.user || existing.user;
      const merged = Array.from(new Set([...(existing.selectedChatIds || []), ...(Array.isArray(r.selectedChatIds) ? r.selectedChatIds : [])]));
      if (merged.length !== existing.selectedChatIds.length) {
        existing.selectedChatIds = merged;
        changed = true;
      }
      existing.serverSync = true;
    } else {
      accounts.set(r.id, {
        id: r.id,
        session: r.session,
        user: r.user || null,
        selectedChatIds: Array.isArray(r.selectedChatIds) ? r.selectedChatIds : [],
        serverSync: true,
        client: null,
        me: null,
        loginClient: null,
        loginPhone: "",
        loginHash: "",
        needsPassword: false,
        passwordHint: "",
      });
      if (!accountOrder.includes(r.id)) accountOrder.push(r.id);
      changed = true;
    }
  }
  // Accounts that were never uploaded (added before sync worked, or while offline)
  // stay here and go up to the server. Accounts already known to the server and now
  // missing from it were removed on another device, so remove them here too.
  for (const id of [...accountOrder]) {
    if (kept.has(id)) continue;
    const acc = accounts.get(id);
    if (!acc) continue;
    if (acc.loginClient || String(id).startsWith("pending:")) continue;
    if (isSyncableAccount(acc) && !acc.serverSync) {
      kept.add(id);
      continue;
    }
    accounts.delete(id);
    const idx = accountOrder.indexOf(id);
    if (idx >= 0) accountOrder.splice(idx, 1);
    void clearAccountData(id);
    changed = true;
  }
  if (changed) saveAccountsToStorage(false);
  const payload = serverAccountsPayload();
  if (payload.length > 0 && payload.some((p) => { const a = accounts.get(p.id); return a && !a.serverSync; })) {
    // First migration from this device: upload the local accounts.
    await pushAccountsToServer();
  } else if (payload.length === 0 && remote.length > 0) {
    // Every account was removed here (or on another device); tell the server.
    await pushAccountsToServer();
  } else if (payload.length > 0 && remote.length === 0) {
    await pushAccountsToServer();
  }
}

loadAccountsFromStorage();

let priorityChatId: string | null = null;

const THUMB_CONCURRENCY = 1;
let thumbActive = 0;
const thumbQueue: Array<() => void> = [];
function acquireThumbSlot(): Promise<void> {
  if (thumbActive < THUMB_CONCURRENCY) { thumbActive += 1; return Promise.resolve(); }
  return new Promise<void>((resolve) => { thumbQueue.push(() => { thumbActive += 1; resolve(); }); });
}
function releaseThumbSlot(): void {
  thumbActive = Math.max(0, thumbActive - 1);
  const next = thumbQueue.shift();
  if (next) next();
}

const messageCache = new Map<string, any>();
function msgKey(accountId: string, chatId: string, id: number): string {
  return `${accountId}:${chatId}:${id}`;
}
async function fetchMessagesBatch(accountId: string, chatId: string, ids: number[]): Promise<void> {
  // A missing message is not kept as an empty entry, so a later call can try again.
  const missing = ids.filter((id) => !messageCache.get(msgKey(accountId, chatId, id)));
  if (!missing.length) return;
  const acc = accounts.get(accountId);
  if (!acc) return;
  const c = await ensureClient(acc);
  const rawChatId = chatId.includes(":") ? chatId.split(":").slice(1).join(":") : chatId;
  const entity = await resolveEntity(acc, rawChatId);
  const chunks: number[][] = [];
  for (let i = 0; i < missing.length; i += 100) chunks.push(missing.slice(i, i + 100));
  for (const ch of chunks) {
    const msgs = await c.getMessages(entity, { ids: ch });
    const arr = Array.isArray(msgs) ? msgs : msgs ? [msgs as any] : [];
    for (const m of arr) if (m && m.id) messageCache.set(msgKey(accountId, chatId, m.id), m);
    for (const id of ch) {
      const k = msgKey(accountId, chatId, id);
      if (!messageCache.get(k)) messageCache.delete(k);
    }
  }
}
function getCachedMessage(accountId: string, chatId: string, id: number): any {
  return messageCache.get(msgKey(accountId, chatId, id));
}

let dbPromise: Promise<IDBDatabase> | null = null;
function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const name of ["chats", "media", "sync", "thumbs"]) {
        if (db.objectStoreNames.contains(name)) db.deleteObjectStore(name);
      }
      if (!db.objectStoreNames.contains("chats")) db.createObjectStore("chats", { keyPath: "key" });
      if (!db.objectStoreNames.contains("media")) db.createObjectStore("media", { keyPath: "key" });
      if (!db.objectStoreNames.contains("sync")) db.createObjectStore("sync", { keyPath: "key" });
      if (!db.objectStoreNames.contains("thumbs")) db.createObjectStore("thumbs", { keyPath: "key" });
    };
    req.onsuccess = () => {
      const database = req.result;
      database.onversionchange = () => {
        try { database.close(); } catch { /* ignore */ }
        dbPromise = null;
      };
      database.onclose = () => { dbPromise = null; };
      resolve(database);
    };
    req.onerror = () => { dbPromise = null; reject(req.error); };
  });
  return dbPromise;
}

async function db<T>(fn: (db: IDBDatabase) => IDBRequest | Promise<T>): Promise<T> {
  const database = await openDb();
  return new Promise((resolve, reject) => {
    const result = fn(database);
    if (result instanceof IDBRequest) {
      result.onsuccess = () => resolve(result.result as T);
      result.onerror = () => reject(result.error);
    } else {
      (result as Promise<T>).then(resolve).catch(reject);
    }
  });
}

async function tx(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => void): Promise<void> {
  const database = await openDb();
  await new Promise<void>((resolve, reject) => {
    const t = database.transaction(store, mode);
    const s = t.objectStore(store);
    fn(s);
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

async function getAll<T>(store: string): Promise<T[]> {
  return db<T[]>((database) => database.transaction(store, "readonly").objectStore(store).getAll());
}

async function getByKey<T>(store: string, key: string): Promise<T | undefined> {
  return db<T | undefined>((database) => database.transaction(store, "readonly").objectStore(store).get(key));
}

async function put(store: string, value: any): Promise<void> {
  await tx(store, "readwrite", (s) => { s.put(value); });
}

async function del(store: string, key: string): Promise<void> {
  await tx(store, "readwrite", (s) => { s.delete(key); });
}

async function clearStore(store: string): Promise<void> {
  await tx(store, "readwrite", (s) => { s.clear(); });
}

async function ensureClient(acc: Account): Promise<TelegramClient> {
  if (acc.client) return acc.client;
  if (!acc.session) throw new AppError("NOT_CONNECTED", "Connect your Telegram account first.", 401);
  const c = new TelegramClient(new StringSession(acc.session), API_ID, API_HASH, { connectionRetries: 3 });
  try {
    await c.connect();
    if (!(await c.checkAuthorization())) {
      removeAccountInternal(acc.id);
      throw new AppError("NOT_CONNECTED", "Connect your Telegram account first.", 401);
    }
    acc.me = await c.getMe();
    acc.client = c;
    acc.session = c.session.save();
    acc.user = toUserInfo(acc.me);
    const realId = String(acc.me.id);
    if (acc.id !== realId) {
      const oldId = acc.id;
      accounts.delete(oldId);
      acc.id = realId;
      accounts.set(realId, acc);
      const idx = accountOrder.indexOf(oldId);
      if (idx >= 0) accountOrder[idx] = realId;
      acc.selectedChatIds = (acc.selectedChatIds || []).map((cid) =>
        String(cid).startsWith(`${oldId}:`) ? `${realId}:${String(cid).slice(oldId.length + 1)}` : cid,
      );
      saveAccountsToStorage();
      await renameAccountInDb(oldId, realId);
    }
    saveAccountsToStorage();
    return c;
  } catch (e) {
    acc.client = null;
    acc.me = null;
    if (e instanceof AppError) throw e;
    const msg = String((e as any)?.errorMessage || (e as any)?.message || e || "");
    const fatal = /AUTH_KEY_UNREGISTERED|AUTH_KEY_INVALID|SESSION_REVOKED|SESSION_EXPIRED|USER_DEACTIVATED|AUTH_KEY_DUPLICATED/i.test(msg);
    if (fatal) {
      removeAccountInternal(acc.id);
      throw new AppError("NOT_CONNECTED", "Connect your Telegram account first.", 401);
    }
    throw new AppError("CONNECTION", "Could not reach Telegram. Check your connection and try again.", 503);
  }
}

function removeAccountInternal(id: string): void {
  const acc = accounts.get(id);
  if (acc?.client) { try { acc.client.disconnect(); } catch { /* ignore */ } }
  accounts.delete(id);
  const idx = accountOrder.indexOf(id);
  if (idx >= 0) accountOrder.splice(idx, 1);
  saveAccountsToStorage();
  void clearAccountData(id);
}

async function clearAccountData(accountId: string): Promise<void> {
  const stores = ["chats", "media", "sync", "thumbs"];
  for (const store of stores) {
    try {
      const all = await getAll<any>(store);
      for (const row of all) {
        if (row.accountId === accountId) await del(store, row.key);
      }
    } catch { /* ignore */ }
  }
  for (const url of thumbUrls.keys()) {
    if (url.startsWith(`${accountId}:`)) {
      const u = thumbUrls.get(url);
      if (u) URL.revokeObjectURL(u);
      thumbUrls.delete(url);
    }
  }
}

async function renameAccountInDb(oldId: string, newId: string): Promise<void> {
  const stores = ["chats", "media", "sync", "thumbs"];
  for (const store of stores) {
    try {
      const all = await getAll<any>(store);
      for (const row of all) {
        if (row.accountId !== oldId) continue;
        const updated = { ...row, accountId: newId };
        if (store === "media" || store === "thumbs") {
          const parts = String(row.key).split(":");
          updated.key = `${newId}:${parts.slice(1).join(":")}`;
        } else if (store === "chats") {
          const parts = String(row.key).split(":");
          updated.key = `${newId}:${parts.slice(1).join(":")}`;
        } else if (store === "sync") {
          const parts = String(row.key).split(":");
          updated.key = `${newId}:${parts.slice(1).join(":")}`;
        }
        await del(store, row.key);
        await put(store, updated);
      }
    } catch { /* ignore */ }
  }
}

const thumbUrls = new Map<string, string>();
const thumbInflight = new Map<string, Promise<string | null>>();
const fileUrls = new Map<string, { url: string; blob: Blob; name: string; mime: string; accountId: string }>();
const fileInflight = new Map<string, Promise<{ url: string; blob: Blob; name: string; mime: string }>>();

function toUserInfo(u: any): UserInfo {
  const name = [u?.firstName, u?.lastName].filter(Boolean).join(" ") || "Telegram user";
  return { id: String(u?.id ?? ""), name, username: u?.username ?? null };
}

async function dialogsForAccount(c: TelegramClient): Promise<any[]> {
  const out: any[] = [];
  const seenIds = new Set<string>();
  const folders: Array<number | undefined> = [undefined, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
  for (const folder of folders) {
    try {
      const opts: any = { limit: 1000 };
      if (folder !== undefined) opts.folder = folder;
      const list = (await c.getDialogs(opts)) as any[];
      if (Array.isArray(list)) {
        for (const d of list) {
          const id = d ? String(d.id) : "";
          if (id && seenIds.has(id)) continue;
          if (id) seenIds.add(id);
          out.push(d);
        }
      }
    } catch { /* ignore a missing folder */ }
  }
  return out;
}

async function resolveEntity(acc: Account, rawChatId: string): Promise<any> {
  const c = await ensureClient(acc);
  try {
    const input = await c.getInputEntity(rawChatId as any);
    if (input) return input;
  } catch { /* fall through to dialogs */ }
  const dialogs = await dialogsForAccount(c);
  const raw = String(rawChatId);
  const found = dialogs.find((d) => {
    if (String(d.id) === raw) return true;
    const entityId = d.entity?.id !== undefined && d.entity?.id !== null ? String(d.entity.id) : null;
    if (!entityId) return false;
    return raw === entityId || raw === `-100${entityId}` || raw === `-${entityId}`;
  });
  if (!found) throw new AppError("NO_CHAT", "This chat is not available. Press Refresh.", 404);
  return found.entity;
}

async function discoverAccountChats(acc: Account, c: TelegramClient): Promise<{ added: string[]; byId: Map<string, any> }> {
  let changed = false;
  const seen = new Set<string>();
  const added: string[] = [];
  const byId = new Map<string, any>();
  const dialogs = await dialogsForAccount(c);
  {
    for (const d of dialogs) {
      if (!d || d.isBot || d.isUser) continue;
      const ent = d.entity || d.inputEntity;
      if (ent && ent.migratedTo) continue;
      const rawId = String(d.id);
      if (!rawId || seen.has(rawId)) continue;
      seen.add(rawId);
      const entity = d.entity;
      byId.set(rawId, d.inputEntity || entity);
      const composite = `${acc.id}:${rawId}`;
      if (!acc.selectedChatIds.includes(composite)) {
        acc.selectedChatIds.push(composite);
        added.push(composite);
        changed = true;
      }
      const kind = d.isGroup ? "group" : d.isChannel ? "channel" : "group";
      const title = d.title || d.name || "Telegram chat";
      try {
        await put("chats", {
          key: `${acc.id}:${rawId}`,
          accountId: acc.id,
          accountName: acc.user?.name || null,
          id: rawId,
          title,
          kind,
          username: entity?.username ?? null,
          updatedAt: Date.now(),
        });
      } catch { /* ignore */ }
    }
  }
  if (changed) saveAccountsToStorage();
  return { added, byId };
}

async function getChatRow(accountId: string, compositeChatId: string): Promise<any> {
  const key = `${accountId}:${compositeChatId.split(":").slice(1).join(":") || compositeChatId}`;
  const rawChatId = compositeChatId.includes(":") ? compositeChatId.split(":").slice(1).join(":") : compositeChatId;
  const row = await getByKey<any>("chats", `${accountId}:${rawChatId}`);
  if (row) return row;
  return { accountId, id: rawChatId, title: "Telegram chat", kind: "group", username: null };
}

function rawChatIdOf(composite: string): string {
  return composite.includes(":") ? composite.split(":").slice(1).join(":") : composite;
}

function attr(doc: any, className: string): any {
  return (doc?.attributes || []).find((a: any) => a?.className === className);
}

function extractMedia(msg: any): MediaItem | null {
  const date = typeof msg?.date === "number" ? msg.date : 0;
  const caption = typeof msg?.message === "string" && msg.message.trim() ? msg.message.slice(0, 4000) : (typeof msg?.text === "string" && msg.text.trim() ? msg.text.slice(0, 4000) : null);
  const groupedId = msg?.groupedId ? String(msg.groupedId) : null;
  const base = { date, caption, groupedId };

  if (msg?.photo) {
    const photo = msg.photo;
    const sizes = [...(photo.sizes || []), ...(photo.videoSizes || [])].filter((s: any) => s && s.type !== "i");
    sizes.sort((a: any, b: any) => (a?.size || a?.sizes?.[a.sizes.length - 1] || 0) - (b?.size || b?.sizes?.[b.sizes.length - 1] || 0));
    const full = sizes[sizes.length - 1];
    if (!full) return null;
    const w = full.w || full.width || null;
    const h = full.h || full.height || null;
    const size = full.size || (Array.isArray(full.sizes) ? full.sizes[full.sizes.length - 1] : null);
    return { id: msg.id, messageId: msg.id, kind: "photo", date, caption, width: w, height: h, duration: null, size: size ? Number(size) : null, groupedId, mime: "image/jpeg", fileName: null, fileId: null, thumbFileId: null };
  }

  const mediaDoc = msg?.media?.document ? msg.media.document : msg?.document;
  const d = mediaDoc;
  if (d) {
    const mime = String(d.mimeType || "").toLowerCase();
    const isImage = mime.startsWith("image/");
    const isVideo = mime.startsWith("video/");
    const isAudio = mime.startsWith("audio/");
    const nameAttr = attr(d, "DocumentAttributeFilename");
    const fileName = nameAttr?.fileName ? String(nameAttr.fileName) : null;
    const lowerName = (fileName || "").toLowerCase();
    const videoAttr = attr(d, "DocumentAttributeVideo");
    const imageAttr = attr(d, "DocumentAttributeImageSize");
    const w = imageAttr?.w || videoAttr?.w || null;
    const h = imageAttr?.h || videoAttr?.h || null;
    const audioAttr = attr(d, "DocumentAttributeAudio");
    const duration = videoAttr?.duration ? Number(videoAttr.duration) : (audioAttr?.duration ? Number(audioAttr.duration) : null);
    let kind: MediaItem["kind"];
    if (isImage) kind = "photo";
    else if (isVideo) kind = "video";
    else if (isAudio) kind = "audio";
    else if (lowerName.endsWith(".apk") || mime.includes("android.package") || mime.includes("apk")) kind = "apk";
    else if (mime.startsWith("application/") || mime.startsWith("text/") || /\.(pdf|docx?|xlsx?|pptx?|txt|zip|rar|7z|json|xml|csv)$/i.test(lowerName)) kind = "document";
    else kind = "other";
    return { id: msg.id, messageId: msg.id, kind, date, caption, width: w, height: h, duration, size: d.size ? Number(d.size) : null, groupedId, mime: mime || "application/octet-stream", fileName, fileId: null, thumbFileId: null };
  }

  return null;
}

function pickThumbSize(msg: any): any {
  const photo = msg?.photo;
  if (photo) {
    const sizes = [...(photo.sizes || []), ...(photo.videoSizes || [])].filter((s: any) => s && s.type !== "i");
    sizes.sort((a: any, b: any) => Math.max(a?.w || 0, a?.h || 0, a?.size || 0) - Math.max(b?.w || 0, b?.h || 0, b?.size || 0));
    let chosen: any = null;
    for (const s of sizes) {
      const m = Math.max(s?.w || 0, s?.h || 0);
      if (m > 0 && m <= 640) chosen = s;
    }
    if (!chosen && sizes.length) chosen = sizes[Math.max(0, sizes.length - 2)] || sizes[sizes.length - 1];
    return chosen || null;
  }
  const doc = msg?.document || msg?.media?.document;
  if (doc) {
    const thumbs = (doc.thumbs || []).filter((t: any) => t && !(typeof t?.className === "string" && t.className.includes("PathSize")));
    thumbs.sort((a: any, b: any) => Math.max(a?.w || 0, a?.h || 0, a?.size || 0) - Math.max(b?.w || 0, b?.h || 0, b?.size || 0));
    let chosen: any = null;
    for (const t of thumbs) {
      const m = Math.max(t?.w || 0, t?.h || 0);
      if (m > 0 && m <= 640) chosen = t;
    }
    if (!chosen && thumbs.length) chosen = thumbs[Math.max(0, thumbs.length - 2)] || thumbs[thumbs.length - 1];
    return chosen || null;
  }
  return null;
}

const VIDEO_PREVIEW_MAX = 480;
const VIDEO_PREVIEW_TIMEOUT = 20000;

function captureVideoFrame(url: string): Promise<Blob | null> {
  return new Promise((resolve) => {
    if (typeof document === "undefined") { resolve(null); return; }
    const video = document.createElement("video");
    video.muted = true;
    video.defaultMuted = true;
    video.playsInline = true;
    video.preload = "auto";
    video.style.cssText = "position:fixed;left:-10000px;top:0;width:2px;height:2px;opacity:0;pointer-events:none;";
    let done = false;
    let seekTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (blob: Blob | null) => {
      if (done) return;
      done = true;
      clearTimeout(timeout);
      if (seekTimer) clearTimeout(seekTimer);
      try { video.pause(); } catch { /* ignore */ }
      video.removeAttribute("src");
      try { video.load(); } catch { /* ignore */ }
      video.remove();
      resolve(blob);
    };
    const timeout = setTimeout(() => finish(null), VIDEO_PREVIEW_TIMEOUT);
    const capture = () => {
      if (done) return;
      try {
        const vw = video.videoWidth;
        const vh = video.videoHeight;
        if (!vw || !vh) { finish(null); return; }
        const scale = Math.min(1, VIDEO_PREVIEW_MAX / Math.max(vw, vh));
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(vw * scale));
        canvas.height = Math.max(1, Math.round(vh * scale));
        const ctx = canvas.getContext("2d");
        if (!ctx) { finish(null); return; }
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        canvas.toBlob((blob) => finish(blob && blob.size > 0 ? blob : null), "image/jpeg", 0.72);
      } catch {
        finish(null);
      }
    };
    video.addEventListener("error", () => finish(null), { once: true });
    video.addEventListener("seeked", capture, { once: true });
    video.addEventListener("loadeddata", () => {
      if (done) return;
      try {
        const d = Number.isFinite(video.duration) ? video.duration : 0;
        if (d > 0.5) {
          video.currentTime = Math.min(1.5, d * 0.1);
          seekTimer = setTimeout(capture, 3000);
          return;
        }
      } catch { /* ignore */ }
      capture();
    }, { once: true });
    video.src = url;
    video.load();
    document.body.appendChild(video);
  });
}

// Build a preview from the video itself when Telegram has no thumbnail.
async function videoFramePreview(item: MediaItem): Promise<Blob | null> {
  try {
    const url = await accountBackend.fileUrl(item);
    if (!url) return null;
    return await captureVideoFrame(url);
  } catch (e) {
    console.warn("CG video preview failed.", e);
    return null;
  }
}

let indexStatus: IndexStatus = { running: false, chatId: null, mode: null, scanned: 0, added: 0, error: null, problems: [], detail: null, report: [], startedAt: null, finishedAt: null };
let syncTask: Promise<{ scanned: number; added: number }> | null = null;

async function saveMedia(accountId: string, chatId: string, item: MediaItem, chatRow?: any): Promise<void> {
  const row = chatRow || (await getChatRow(accountId, chatId));
  const marker = parseSplitCaption(item.caption);
  const extra = marker ? splitRowOverrides(marker, item.size) : {};
  await put("media", {
    key: `${accountId}:${chatId}:${item.messageId}`,
    accountId,
    accountName: null,
    chatId,
    messageId: item.messageId,
    chatTitle: row.title,
    chatKind: row.kind,
    chatUsername: row.username ?? null,
    kind: item.kind,
    date: item.date,
    caption: item.caption,
    width: item.width,
    height: item.height,
    duration: item.duration,
    size: item.size,
    groupedId: item.groupedId,
    mime: item.mime,
    fileName: item.fileName,
    ...extra,
  });
}

// One part of a split file. Index 0 is the visible item. Other parts are linked by splitGroup.
function splitRowOverrides(marker: SplitMarker, partBytes: number | null): Record<string, any> {
  const mime = marker.mime || guessMimeFromName(marker.name);
  const kind = kindForSplitName(marker.name, mime);
  const first = marker.index === 0;
  return {
    kind,
    mime,
    fileName: marker.name,
    caption: null,
    duration: null,
    width: null,
    height: null,
    size: first ? marker.totalSize : (partBytes ?? null),
    splitGroup: marker.group,
    splitIndex: marker.index,
    splitCount: marker.count,
    splitTotal: marker.totalSize,
    splitPartSize: marker.partSize,
    splitName: marker.name,
    splitMime: mime,
    splitBytes: partBytes ?? null,
  };
}

async function splitPartRows(accountId: string, chatId: string, group: string): Promise<any[]> {
  const rows = await getAll<any>("media");
  return rows
    .filter((r) => r.accountId === accountId && r.chatId === chatId && r.splitGroup === group)
    .sort((a, b) => Number(a.splitIndex || 0) - Number(b.splitIndex || 0));
}

async function saveSyncState(state: SyncState): Promise<void> {
  await put("sync", state);
}

async function cleanupBadChatRows(): Promise<void> {
  const rows = await getAll<any>("chats");
  for (const r of rows) {
    if (String(r.id ?? "").includes(":")) await del("chats", r.key);
  }
}

const MAX_PAGES_PER_RUN = 1000000;
const MAX_PAGES_PER_CHAT = 1000000;

async function runSync(mode: "sync" | "full"): Promise<{ scanned: number; added: number }> {
  try {
    if (localStorage.getItem("cg_sync_reset_v6") !== "1") {
      await clearStore("sync");
      localStorage.setItem("cg_sync_reset_v6", "1");
    }
  } catch { /* ignore */ }
  const fullMode = mode === "full";
  let scanned = 0;
  let added = 0;
  const problems: string[] = [];
  let pagesUsed = 0;
  indexStatus = { running: true, chatId: null, mode, scanned: 0, added: 0, error: null, problems: [], detail: null, report: [], startedAt: Date.now(), finishedAt: null };
  try {
    try { await cleanupBadChatRows(); } catch { /* ignore */ }
    for (const accId of accountOrder) {
      const acc = accounts.get(accId);
      if (!acc) continue;
      let c: TelegramClient;
      try { c = await ensureClient(acc); } catch (e) {
        problems.push(e instanceof Error ? e.message : "Account not connected.");
        indexStatus.problems = [...problems];
        continue;
      }
      let discovered: { added: string[]; byId: Map<string, any> } = { added: [], byId: new Map() };
      try { discovered = await discoverAccountChats(acc, c); } catch { /* keep the chats we already have */ }
      const newSet = new Set(discovered.added);
      const knownMedia = new Set<string>();
      const mediaCountByChat = new Map<string, number>();
      try {
        for (const r of await getAll<any>("media")) if (r.accountId === acc.id && r.key) {
          knownMedia.add(String(r.key));
          if (r.chatId) mediaCountByChat.set(String(r.chatId), (mediaCountByChat.get(String(r.chatId)) || 0) + 1);
        }
      } catch { /* ignore */ }
      const syncRows = new Map<string, SyncState>();
      try {
        for (const r of await getAll<any>("sync")) if (r.accountId === acc.id && r.key) syncRows.set(String(r.key), r as SyncState);
      } catch { /* ignore */ }
      try {
        let recovered = false;
        const chatRows = await getAll<any>("chats");
        for (const r of chatRows) {
          if (r.accountId !== acc.id) continue;
          const rawId = String(r.id ?? "");
          if (!rawId || rawId.includes(":")) continue;
          const composite = `${acc.id}:${rawId}`;
          if (!acc.selectedChatIds.includes(composite)) {
            acc.selectedChatIds.push(composite);
            recovered = true;
          }
        }
        if (recovered) saveAccountsToStorage();
      } catch { /* ignore */ }
      const pending = acc.selectedChatIds.filter((id) => !newSet.has(id));
      const unfinished = pending.filter((id) => {
        const st = syncRows.get(`${acc.id}:${id}`);
        const hasMedia = (mediaCountByChat.get(id) || 0) > 0;
        return !hasMedia || !st || !st.done || !st.topId;
      });
      const unfinishedSet = new Set(unfinished);
      const rest = pending.filter((id) => !unfinishedSet.has(id));
      let syncOrder = [...discovered.added, ...unfinished, ...rest];
      if (priorityChatId) {
        const rawPriority = String(priorityChatId).includes(":") ? String(priorityChatId).split(":").slice(1).join(":") : String(priorityChatId);
        const match = syncOrder.find((id) => id === priorityChatId || (String(id).includes(":") ? String(id).split(":").slice(1).join(":") : String(id)) === rawPriority);
        if (match) {
          syncOrder = [match, ...syncOrder.filter((id) => id !== match)];
          if (!fullMode) {
            syncOrder = [match];
          }
        }
      }

      for (const compositeChatId of syncOrder) {
        if (pagesUsed >= MAX_PAGES_PER_RUN) break;
        const rawChatId = rawChatIdOf(compositeChatId);
        const chatRow = await getChatRow(acc.id, compositeChatId);
        indexStatus.chatId = compositeChatId;
        indexStatus.detail = `Scanning ${chatRow.title}…`;
        const savedState = syncRows.get(`${acc.id}:${compositeChatId}`) || null;
        const hasMedia = (mediaCountByChat.get(compositeChatId) || 0) > 0;
        const isNewChat = !savedState || (!savedState.topId && savedState.done) || !hasMedia;
        let state: SyncState = savedState
          ? { ...savedState }
          : { key: `${acc.id}:${compositeChatId}`, accountId: acc.id, chatId: compositeChatId, nextOffset: 0, done: false, topId: 0 };
        if (isNewChat || (fullMode && state.done) || (!hasMedia && state.done)) state = { ...state, nextOffset: 0, done: false, topId: 0 };
        const oldTopId = (fullMode || !hasMedia) ? 0 : state.topId;
        const resuming = !isNewChat && !savedState?.done && state.nextOffset > 0;
        let offsetId = resuming ? state.nextOffset : 0;
        let entity: any = discovered.byId.get(rawChatId);
        if (!entity) {
          try { entity = await resolveEntity(acc, rawChatId); } catch (e) {
            problems.push(`Could not open ${chatRow.title}: ${e instanceof Error ? e.message : "not available"}`);
            indexStatus.problems = [...problems];
            continue;
          }
        }
        const budget = Math.min(MAX_PAGES_PER_CHAT, MAX_PAGES_PER_RUN - pagesUsed);
        const modeCap = fullMode ? MAX_PAGES_PER_CHAT : 3;
        const maxPages = Math.min(modeCap, budget);
        let pages = 0;
        let chatDone = false;
        let chatScanned = 0;
        let chatAdded = 0;
        let firstMsgSample = "";
        try {
          while (pages < maxPages) {
            const messages = await c.getMessages(entity, { limit: 100, offsetId });
            pages += 1;
            pagesUsed += 1;
            const list = Array.isArray(messages) ? messages : [];
            indexStatus.detail = `${chatRow.title}: page ${pages}, ${list.length} messages, last id ${list.length ? list[list.length - 1]?.id : "-"}`;
            if (!list.length) { chatDone = true; state.done = true; state.nextOffset = 0; break; }
            const lastId = list[list.length - 1]?.id ?? 0;
            if (offsetId !== 0 && lastId === offsetId) { chatDone = true; state.done = true; state.nextOffset = 0; break; }
            for (const msg of list) {
              scanned += 1;
              chatScanned += 1;
              if (!firstMsgSample) firstMsgSample = `msg ${msg?.id} media=${msg?.media?.className || (msg?.photo ? "Photo" : (msg?.document ? "Document" : "none"))}`;
              const mkey = `${acc.id}:${compositeChatId}:${msg.id}`;
              const exists = knownMedia.has(mkey);
              const item = extractMedia(msg);
              if (item) {
                chatAdded += 1;
                if (!exists) { added += 1; knownMedia.add(mkey); }
                await saveMedia(acc.id, compositeChatId, item, chatRow);
              }
            }
            state.nextOffset = lastId;
            if (list[0]?.id && (!state.topId || list[0].id > state.topId)) state.topId = list[0].id;
            indexStatus.scanned = scanned;
            indexStatus.added = added;
            indexStatus.problems = [...problems];
            await new Promise<void>((resolve) => { setTimeout(resolve, 0); });
            if (!isNewChat && !resuming && oldTopId > 0 && lastId <= oldTopId) { chatDone = true; state.done = true; state.nextOffset = 0; break; }
            offsetId = lastId;
          }
        } catch (e) {
          problems.push(`Could not read ${chatRow.title}: ${e instanceof Error ? e.message : "Telegram error"}`);
          indexStatus.problems = [...problems];
        }

        const reportLine = `${chatRow.title} (${chatRow.kind}) [${acc.user?.name || acc.id}]: scanned ${chatScanned}, found ${chatAdded} media${chatScanned === 0 ? " [NO MESSAGES]" : (chatAdded === 0 ? ` [0 media; sample: ${firstMsgSample}]` : "")}`;
        indexStatus.report = [...(indexStatus.report || []), reportLine];
        if (chatScanned === 0) {
          problems.push(`No messages returned for ${chatRow.title} (chat may be empty, migrated, or not reachable).`);
          indexStatus.problems = [...problems];
        } else {
          indexStatus.detail = `${chatRow.title}: scanned ${chatScanned} messages, found ${chatAdded} media.`;
        }
        state.key = `${acc.id}:${compositeChatId}`;
        state.accountId = acc.id;
        state.chatId = compositeChatId;
        if (!chatDone && state.nextOffset > 0) state.done = false;
        await saveSyncState(state);
        syncRows.set(state.key, state);
        await put("chats", { key: `${acc.id}:${rawChatId}`, accountId: acc.id, id: rawChatId, title: chatRow.title, kind: chatRow.kind, username: chatRow.username ?? null, updatedAt: Date.now() });
      }
    }

    if (problems.length) console.warn("Account sync problems:", problems);
    indexStatus.problems = [...problems];
    if (problems.length && scanned === 0) indexStatus.error = problems[0];

    try {
      const bots = localBot.listBots();
      const allowedBotIds = new Set(bots.map((b) => `bot:${b.id}`));
      const allMediaRows = await getAll<any>("media");
      for (const r of allMediaRows) {
        if (r.accountId && String(r.accountId).startsWith("bot:") && !allowedBotIds.has(r.accountId)) await del("media", r.key);
      }
      const allChatRows = await getAll<any>("chats");
      for (const r of allChatRows) {
        if (r.accountId && String(r.accountId).startsWith("bot:") && !allowedBotIds.has(r.accountId)) await del("chats", r.key);
      }
      const activeBot = localBot.getActiveBot();
      if (activeBot) {
        const pseudoAccountId = `bot:${activeBot.id}`;
        const pseudoAccountName = activeBot.user?.name || "Telegram bot";
        try {
          const items = await localBot.syncBot(activeBot, 10);
          const savedChats = new Set<string>();
          for (const it of items) {
            const rawChatId = String(it.chatId);
            const compositeChatId = `${pseudoAccountId}:${rawChatId}`;
            if (!savedChats.has(rawChatId)) {
              savedChats.add(rawChatId);
              const existingChat = await getByKey<any>("chats", `${pseudoAccountId}:${rawChatId}`);
              await put("chats", {
                key: `${pseudoAccountId}:${rawChatId}`,
                accountId: pseudoAccountId,
                accountName: pseudoAccountName,
                id: rawChatId,
                title: it.chatTitle,
                kind: it.chatKind,
                username: it.chatUsername,
                updatedAt: existingChat?.updatedAt || Date.now(),
              });
            }
            const botMarker = parseSplitCaption(it.caption);
            await put("media", {
              key: `${pseudoAccountId}:${rawChatId}:${it.messageId}`,
              accountId: pseudoAccountId,
              accountName: pseudoAccountName,
              chatId: compositeChatId,
              messageId: it.messageId,
              chatTitle: it.chatTitle,
              chatKind: it.chatKind,
              chatUsername: it.chatUsername,
              kind: it.kind,
              date: it.date,
              caption: it.caption,
              width: it.width,
              height: it.height,
              duration: it.duration,
              size: it.size,
              groupedId: it.groupedId,
              mime: it.mime,
              fileName: it.fileName,
              fileId: it.fileId,
              thumbFileId: it.thumbFileId,
              ...(botMarker ? splitRowOverrides(botMarker, it.size) : {}),
            });
          }
          if (items.length) {
            added += items.length;
            scanned += items.length;
            indexStatus.scanned = scanned;
            indexStatus.added = added;
          }
        } catch (e) {
          problems.push(e instanceof Error ? e.message : "Bot sync failed.");
          indexStatus.problems = [...problems];
        }
      }
    } catch { /* ignore bot sync errors */ }

    return { scanned, added };
  } catch (e) {
    indexStatus.error = e instanceof Error ? e.message : "Sync failed.";
    throw e;
  } finally {
    indexStatus.running = false;
    indexStatus.finishedAt = Date.now();
    syncTask = null;
  }
}

const STREAM_CHUNK_SECONDS = 10;
const STREAM_CAP_SECONDS = 20 * 60;
const STREAM_MIN_CHUNK = 64 * 1024;
const STREAM_MAX_CHUNK = 1024 * 1024;
const STREAM_MIN_LEAD = 1024 * 1024;

let streamPlaybackSeconds = 0;
export function setStreamPlaybackTime(seconds: number | null): void {
  streamPlaybackSeconds = seconds !== null && Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
}

const streamErrors = new Map<string, string>();
function streamKey(accountId: string, chatId: string, messageId: number): string {
  return `${accountId}:${chatId}:${messageId}`;
}

import { prepareVideoStream } from "./videoStreamWorker";
export { prepareVideoStream };

if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
  navigator.serviceWorker.addEventListener("message", (event) => {
    const data = event.data as any;
    if (!data || data.type !== "tg-range-request") return;
    const port = event.ports && event.ports[0];
    if (!port) return;
    void serveStreamRange(data, port);
  });
}

const STREAM_PART_SIZE = 512 * 1024;
const STREAM_PART_CACHE_MAX = 64;
// Prefetch 3 chunks ahead (1 active + 3 prefetched = 4 x 512 KB = 2 MB),
// matching teleproto's DOWNLOAD_RESOURCE_LIMIT so parallel download sessions stay busy.
const STREAM_PREFETCH_AHEAD = 3;
const streamPartCache = new Map<string, Uint8Array>();
const streamPartInflight = new Map<string, Promise<Uint8Array>>();
function streamPartKey(accountId: string, chatId: string, messageId: number, partIndex: number): string {
  return `${accountId}:${chatId}:${messageId}:${partIndex}`;
}
function getCachedPart(key: string): Uint8Array | null {
  const part = streamPartCache.get(key);
  if (!part) return null;
  streamPartCache.delete(key);
  streamPartCache.set(key, part);
  return part;
}
function putCachedPart(key: string, part: Uint8Array): void {
  streamPartCache.delete(key);
  streamPartCache.set(key, part);
  while (streamPartCache.size > STREAM_PART_CACHE_MAX) {
    const oldest = streamPartCache.keys().next().value;
    if (oldest === undefined) break;
    streamPartCache.delete(oldest);
  }
}

const STREAM_PING_MS = 10000;
let activeStreamRanges = 0;
let streamPingTimer: number | null = null;
function startStreamPing(): void {
  activeStreamRanges += 1;
  if (streamPingTimer !== null) return;
  streamPingTimer = window.setInterval(() => {
    void fetch("__tgstream/ping", { cache: "no-store" }).catch(() => {});
  }, STREAM_PING_MS);
}
function stopStreamPing(): void {
  activeStreamRanges = Math.max(0, activeStreamRanges - 1);
  if (activeStreamRanges === 0 && streamPingTimer !== null) {
    window.clearInterval(streamPingTimer);
    streamPingTimer = null;
  }
}

type StreamFile = { location: any; dcId: number; size: number };
function streamFileOf(msg: any, client: TelegramClient): StreamFile | null {
  const doc = msg?.media?.document || msg?.document;
  if (!doc || !doc.id) return null;
  const dc = Number(doc.dcId);
  return {
    location: new Api.InputDocumentFileLocation({
      id: doc.id,
      accessHash: doc.accessHash,
      fileReference: doc.fileReference,
      thumbSize: "",
    }),
    dcId: dc > 0 ? dc : client.session.dcId,
    size: Number(doc.size) || 0,
  };
}

async function serveStreamRange(
  data: { search?: string; start?: number; end?: number },
  port: MessagePort,
): Promise<void> {
  const params = new URLSearchParams(data.search || "");
  const accountId = params.get("account") || "";
  const compositeChatId = params.get("chat") || "";
  const messageId = Number(params.get("id") || 0);
  const totalSize = Math.max(0, Math.floor(Number(params.get("size") || 0)));
  const durationSec = Math.max(0, Number(params.get("duration") || 0));
  const start = Math.max(0, Math.floor(Number(data.start) || 0));
  const end = typeof data.end === "number" && data.end >= start ? Math.floor(data.end) : null;
  const key = streamKey(accountId, compositeChatId, messageId);

  let stopped = false;
  let allowance = 0;
  let pumping = false;
  // Pulls can arrive before the video is set up. Hold them until setup is done.
  let ready = false;
  let sent = 0;
  let gateTimer: number | null = null;
  let client: TelegramClient | null = null;
  let fileMsg: any = null;
  let file: StreamFile | null = null;
  // A split video has several documents. It has a splitGroup row in the database.
  // Normal videos never use this list. They use the old single-file path.
  let splitMode = false;
  let fileParts: { id: number; file: StreamFile | null; size: number }[] = [];
  let lastAbort: AbortController | null = null;
  let currentPart: { key: string; bytes: Uint8Array } | null = null;
  let lastProgressEmitAt = 0;

  function emitStreamProgress(loadedBytes: number, force = false): void {
    if (typeof window === "undefined") return;
    const now = Date.now();
    if (!force && now - lastProgressEmitAt < 300) return;
    lastProgressEmitAt = now;
    try {
      window.dispatchEvent(new CustomEvent("cg-stream-progress", {
        detail: {
          accountId,
          chatId: compositeChatId,
          messageId,
          start,
          pos: start + loadedBytes,
          loaded: loadedBytes,
          total: totalSize > 0 ? totalSize : null,
        },
      }));
    } catch {
      /* ignore */
    }
  }

  startStreamPing();

  const rangeEnd =
    end !== null
      ? end + 1
      : totalSize > 0
        ? totalSize
        : Number.MAX_SAFE_INTEGER;

  const rawBps = durationSec > 0 && totalSize > 0 ? totalSize / durationSec : 0;
  const bps = rawBps >= 2048 && rawBps <= 64 * 1024 * 1024 ? rawBps : 0;
  const chunkSize =
    bps > 0
      ? Math.min(STREAM_MAX_CHUNK, Math.max(STREAM_MIN_CHUNK, Math.round((bps * STREAM_CHUNK_SECONDS) / 4096) * 4096))
      : 512 * 1024;
  const startLead = Math.max(STREAM_MIN_LEAD, chunkSize * 2);
  const capAhead = bps > 0 ? Math.floor(Math.max(bps, 128 * 1024) * STREAM_CAP_SECONDS) : null;
  const STREAM_REQUEST_TIMEOUT_MS = 25000;
  const STREAM_MAX_ATTEMPTS = 4;
  const STREAM_RETRY_PAUSE_MS = 700;

  function allowedEnd(): number {
    const limit = totalSize > 0 ? Math.min(rangeEnd, totalSize) : rangeEnd;
    if (capAhead === null) return limit;
    const playhead = Math.floor(streamPlaybackSeconds * bps);
    return Math.min(limit, Math.max(start + startLead, playhead + capAhead));
  }

  function clearGate(): void {
    if (gateTimer !== null) {
      window.clearTimeout(gateTimer);
      gateTimer = null;
    }
  }

  function scheduleGate(): void {
    if (gateTimer !== null || stopped) return;
    gateTimer = window.setTimeout(() => {
      gateTimer = null;
      if (!stopped && allowance > 0) void pump();
    }, 500);
  }

  function stop(send?: { type: "done" } | { type: "error"; message: string }): void {
    if (stopped) return;
    stopped = true;
    clearGate();
    stopStreamPing();
    try {
      lastAbort?.abort();
    } catch {
      /* ignore */
    }
    lastAbort = null;
    console.info("CG stream: range stopped", { start, sent, reason: send ? send.type : "cancel" });
    if (send) {
      try {
        port.postMessage(send);
      } catch {
        /* ignore */
      }
    }
  }

  function finish(): void {
    if (!splitMode) streamErrors.delete(key);
    stop({ type: "done" });
  }

  function fail(e: unknown): void {
    if (stopped) return;
    const message = e instanceof Error ? e.message : "Could not load this video.";
    streamErrors.set(key, message);
    console.warn("CG stream: range failed.", start, sent, message);
    try {
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("cg-stream-error", {
          detail: { accountId, chatId: compositeChatId, messageId, message },
        }));
      }
    } catch {
      /* ignore */
    }
    stop({ type: "error", message });
  }

  // Normal video: fetch the one message again when its file link is old.
  async function reloadMessage(): Promise<void> {
    if (!client) return;
    const acc = accounts.get(accountId);
    if (!acc) return;
    try {
      const entity = await resolveEntity(acc, rawChatIdOf(compositeChatId));
      const msgs = await client.getMessages(entity, { ids: [messageId] });
      const msg = Array.isArray(msgs) ? msgs[0] : msgs;
      if (!msg) return;
      messageCache.set(msgKey(accountId, compositeChatId, messageId), msg);
      fileMsg = msg;
      const next = streamFileOf(msg, client);
      if (next) file = next;
    } catch {
      /* keep the old location */
    }
  }

  // Split video: fetch one part message again when its file link is old.
  async function reloadPart(index: number): Promise<void> {
    if (!client) return;
    const acc = accounts.get(accountId);
    const part = fileParts[index];
    if (!acc || !part) return;
    try {
      const entity = await resolveEntity(acc, rawChatIdOf(compositeChatId));
      const msgs = await client.getMessages(entity, { ids: [part.id] });
      const msg = Array.isArray(msgs) ? msgs[0] : msgs;
      if (!msg) return;
      messageCache.set(msgKey(accountId, compositeChatId, part.id), msg);
      if (index === 0) fileMsg = msg;
      const next = streamFileOf(msg, client);
      if (next) {
        fileParts[index].file = next;
        if (fileParts[index].size <= 0) fileParts[index].size = next.size;
        if (index === 0) file = next;
      }
    } catch {
      /* keep the old location */
    }
  }

  // Map a byte position in the whole file to a part of the file (split files only have one part).
  function locateChunk(pos: number): { seg: number; localChunk: number; cacheKey: string; offsetInChunk: number } | null {
    let acc = 0;
    for (let i = 0; i < fileParts.length; i += 1) {
      const size = fileParts[i].size || 0;
      if (size <= 0) continue;
      if (pos < acc + size) {
        const off = pos - acc;
        const localChunk = Math.floor(off / STREAM_PART_SIZE);
        return {
          seg: i,
          localChunk,
          cacheKey: `${accountId}:${compositeChatId}:${messageId}:seg${i}:${localChunk}`,
          offsetInChunk: off - localChunk * STREAM_PART_SIZE,
        };
      }
      acc += size;
    }
    return null;
  }

  function fetchPart(info: { seg: number; localChunk: number; cacheKey: string }): Promise<Uint8Array> {
    const cacheKey = info.cacheKey;
    const cached = getCachedPart(cacheKey);
    if (cached) return Promise.resolve(cached);
    const existing = streamPartInflight.get(cacheKey);
    if (existing) return existing;
    if (!client) return Promise.reject(new Error("This video is not available anymore."));
    const origin = info.localChunk * STREAM_PART_SIZE;
    // IMPORTANT: Never tie a shared inflight download to one range request's `stopped` flag or abort controller.
    // On Android WebView, `<video>` routinely cancels an initial probe range (`bytes=0-`) and immediately opens
    // a new range at the same chunk; aborting the shared task would fail the new live request.
    const task = (async (): Promise<Uint8Array> => {
      let lastError: unknown = null;
      for (let attempt = 1; attempt <= STREAM_MAX_ATTEMPTS; attempt++) {
        const partFile = splitMode ? fileParts[info.seg]?.file : file;
        if (!partFile) throw new Error("This video is not available anymore.");
        const abort = new AbortController();
        const timer = window.setTimeout(() => {
          try {
            abort.abort();
          } catch {
            /* ignore */
          }
        }, STREAM_REQUEST_TIMEOUT_MS);
        try {
          const dcId = partFile.dcId;
          const location = partFile.location;
          const files = (client as any)._files;
          const res = await files.run(
            "download",
            dcId,
            () => new Api.upload.GetFile({ location, offset: origin, limit: STREAM_PART_SIZE, precise: false } as any),
            abort.signal,
          );
          window.clearTimeout(timer);
          const bytes = res && res.bytes ? res.bytes : null;
          if (!bytes || !bytes.length) throw new Error("Telegram returned no data for this part.");
          const part = new Uint8Array(bytes.length);
          part.set(bytes);
          putCachedPart(cacheKey, part);
          return part;
        } catch (e) {
          window.clearTimeout(timer);
          lastError = e;
          const errorMessage = String((e as any)?.errorMessage || (e instanceof Error ? e.message : e) || "");
          const newDc = Number((e as any)?.newDc || 0);
          if (newDc > 0 || /^FILE_MIGRATE/i.test(errorMessage)) {
            if (newDc > 0) {
              if (splitMode && fileParts[info.seg]?.file) fileParts[info.seg].file = { ...fileParts[info.seg].file!, dcId: newDc };
              else if (!splitMode && file) file = { ...file, dcId: newDc };
            }
            continue;
          }
          if (/FILE_REFERENCE|FILE_TOKEN/i.test(errorMessage)) {
            if (splitMode) await reloadPart(info.seg);
            else await reloadMessage();
            continue;
          }
          console.warn("CG stream: part failed", { seg: info.seg, localChunk: info.localChunk, attempt, error: errorMessage });
          if (attempt < STREAM_MAX_ATTEMPTS) {
            await new Promise((resolve) => window.setTimeout(resolve, STREAM_RETRY_PAUSE_MS * attempt));
          }
        }
      }
      const reason = lastError instanceof Error && lastError.message ? lastError.message : "no answer";
      throw new Error(`Telegram stopped sending this video (${reason}). Check your connection and try again.`);
    })();
    streamPartInflight.set(cacheKey, task);
    task.finally(() => {
      if (streamPartInflight.get(cacheKey) === task) streamPartInflight.delete(cacheKey);
    }).catch(() => {});
    return task;
  }

  // Prefetch ahead while avoiding saturating Telegram slots during initial MP4 probes / moov seeks.
  function prefetchAhead(curPos: number, curInfo: { seg: number; localChunk: number; offsetInChunk: number }, limit: number): void {
    if (stopped) return;
    const effectiveLimit = Math.min(limit, rangeEnd);
    if (rangeEnd - start <= STREAM_PART_SIZE) return;
    const curRemaining = splitMode
      ? Math.min(
          STREAM_PART_SIZE - curInfo.offsetInChunk,
          Math.max(1, (fileParts[curInfo.seg]?.size || STREAM_PART_SIZE) - curInfo.localChunk * STREAM_PART_SIZE - curInfo.offsetInChunk),
        )
      : STREAM_PART_SIZE - curInfo.offsetInChunk;
    const steps = start === 0 && sent === 0 ? 2 : STREAM_PREFETCH_AHEAD;
    let cursor = curPos + curRemaining;
    for (let step = 0; step < steps; step += 1) {
      if (cursor >= effectiveLimit) break;
      let nextInfo: { seg: number; localChunk: number; cacheKey: string; offsetInChunk: number } | null;
      if (splitMode) {
        nextInfo = locateChunk(cursor);
      } else {
        const partIndex = Math.floor(cursor / STREAM_PART_SIZE);
        nextInfo = {
          seg: 0,
          localChunk: partIndex,
          cacheKey: streamPartKey(accountId, compositeChatId, messageId, partIndex),
          offsetInChunk: 0,
        };
      }
      if (!nextInfo) break;
      if (!streamPartCache.has(nextInfo.cacheKey) && !streamPartInflight.has(nextInfo.cacheKey)) {
        void fetchPart(nextInfo).catch(() => {});
      }
      // Advance past this chunk (handles split segment sizes that are not exact multiples of 512 KB).
      if (splitMode) {
        const segSize = fileParts[nextInfo.seg]?.size || STREAM_PART_SIZE;
        const remainingInChunk = Math.min(STREAM_PART_SIZE - nextInfo.offsetInChunk, segSize - nextInfo.localChunk * STREAM_PART_SIZE - nextInfo.offsetInChunk);
        cursor += Math.max(1, remainingInChunk);
      } else {
        cursor = (nextInfo.localChunk + 1) * STREAM_PART_SIZE;
      }
    }
  }

  async function pump(): Promise<void> {
    if (pumping || stopped || !ready) return;
    pumping = true;
    try {
      while (allowance > 0 && !stopped) {
        const pos = start + sent;
        const limit = allowedEnd();
        if (pos >= limit) {
          scheduleGate();
          return;
        }
        // Normal video: old single-file path. There is one Telegram document.
        // Split video: find the part that holds this byte position.
        let info: { seg: number; localChunk: number; cacheKey: string; offsetInChunk: number } | null;
        if (splitMode) {
          info = locateChunk(pos);
          if (!info) {
            if (pos >= rangeEnd) finish();
            else fail(new Error("The video data is not complete. Try again."));
            return;
          }
        } else {
          const partIndex = Math.floor(pos / STREAM_PART_SIZE);
          info = {
            seg: 0,
            localChunk: partIndex,
            cacheKey: streamPartKey(accountId, compositeChatId, messageId, partIndex),
            offsetInChunk: pos - partIndex * STREAM_PART_SIZE,
          };
        }
        if (!currentPart || currentPart.key !== info.cacheKey) {
          emitStreamProgress(sent);
          const part = await fetchPart(info);
          if (stopped) return;
          currentPart = { key: info.cacheKey, bytes: part };
        }
        prefetchAhead(pos, info, limit);
        const offsetInPart = info.offsetInChunk;
        if (offsetInPart >= currentPart.bytes.length) {
          // Normal video: the old code closes the stream here.
          // Split video: a short part is an error.
          if (pos >= rangeEnd || !splitMode) finish();
          else fail(new Error("Telegram returned less video data than expected. Try again."));
          return;
        }
        const take = Math.min(
          chunkSize,
          limit - pos,
          rangeEnd - pos,
          currentPart.bytes.length - offsetInPart,
        );
        if (take <= 0) {
          scheduleGate();
          return;
        }
        const out = new Uint8Array(take);
        out.set(currentPart.bytes.subarray(offsetInPart, offsetInPart + take));
        sent += take;
        allowance -= 1;
        emitStreamProgress(sent, sent === take);
        try {
          port.postMessage({ type: "chunk", buffer: out.buffer }, [out.buffer]);
        } catch {
          /* ignore */
        }
        if (pos + take >= rangeEnd) {
          finish();
          return;
        }
      }
    } catch (e) {
      fail(e);
    } finally {
      pumping = false;
    }
  }

  port.onmessage = (event) => {
    const msgData = event.data as any;
    if (!msgData) return;
    if (msgData.type === "cancel") {
      stop();
      return;
    }
    if (msgData.type === "pull") {
      allowance += 1;
      void pump();
    }
  };

  try {
    if (!accountId || !compositeChatId || !messageId) throw new Error("This video is not valid.");
    const acc = accounts.get(accountId);
    if (!acc) throw new Error("Connect your Telegram account first.");
    streamErrors.delete(key);
    client = await ensureClient(acc);
    if (stopped) return;
    // Split videos have a splitGroup value in their saved media row. Normal videos do not.
    let splitRows: any[] | null = null;
    try {
      const first = await getByKey<any>("media", key);
      if (first?.splitGroup) {
        const siblings = await splitPartRows(accountId, compositeChatId, String(first.splitGroup));
        if (siblings.length > 1) splitRows = siblings;
      }
    } catch {
      /* treat it as a normal video */
    }
    if (splitRows) {
      // Split video: join the parts as one file.
      splitMode = true;
      await fetchMessagesBatch(accountId, compositeChatId, splitRows.map((r) => Number(r.messageId)));
      if (stopped) return;
      fileParts = [];
      for (const row of splitRows) {
        const id = Number(row.messageId);
        const msg = getCachedMessage(accountId, compositeChatId, id);
        const sf = msg ? streamFileOf(msg, client!) : null;
        if (!sf) continue;
        // Use the saved byte size of each part when it is known.
        let size = sf.size;
        const rowPart = Number(row.splitBytes || 0);
        if (rowPart > 0) size = rowPart;
        else if (!(size > 0)) size = Number(row.size || 0);
        fileParts.push({ id, file: sf, size });
      }
      if (!fileParts.length) throw new Error("This video is not available anymore.");
      // The parts must add up to the size the player asked for.
      let remaining = totalSize;
      for (const p of fileParts) {
        if (!(p.size > 0)) throw new Error("This video is not complete. Send it again.");
        if (remaining > 0 && p.size > remaining) p.size = remaining;
        remaining -= p.size;
      }
      if (remaining > 0) throw new Error("This video is not complete. Send it again.");
      file = fileParts[0].file;
    } else {
      // Normal video: old single-file path. No split checks here.
      await fetchMessagesBatch(accountId, compositeChatId, [messageId]);
      fileMsg = getCachedMessage(accountId, compositeChatId, messageId);
      if (!fileMsg) {
        // Try one direct fetch before we give up.
        try {
          const entity = await resolveEntity(acc, rawChatIdOf(compositeChatId));
          const msgs = await client!.getMessages(entity, { ids: [messageId] });
          const one = Array.isArray(msgs) ? msgs[0] : msgs;
          if (one && one.id) {
            messageCache.set(msgKey(accountId, compositeChatId, messageId), one);
            fileMsg = one;
          }
        } catch (e) {
          console.warn("CG stream: message fetch failed.", e);
        }
      }
      if (!fileMsg) {
        console.warn("CG stream: message not found.", { accountId, compositeChatId, messageId });
        throw new Error("This video is not available anymore.");
      }
      if (stopped) return;
      file = streamFileOf(fileMsg, client!);
      if (!file) {
        const doc0 = fileMsg?.media?.document || fileMsg?.document;
        console.warn("CG stream: message has no video file.", { compositeChatId, messageId, className: fileMsg?.className, media: fileMsg?.media?.className, docId: doc0?.id });
        throw new Error("This video is not available anymore.");
      }
    }
    ready = true;
    console.info("CG stream: range start", { start, end, totalSize, split: splitMode, parts: splitMode ? fileParts.length : 1, bps: Math.round(bps), chunkSize });
    await pump();
  } catch (e) {
    fail(e);
  }
}

async function resetLocalAccountData(): Promise<void> {
  serverSyncActive = false;
  lastPushedAccountsJson = null;
  if (serverPushTimer !== null) { clearTimeout(serverPushTimer); serverPushTimer = null; }
  for (const id of [...accountOrder]) {
    const acc = accounts.get(id);
    if (acc?.client) { try { acc.client.disconnect(); } catch { /* ignore */ } }
  }
  accounts.clear();
  accountOrder.length = 0;
  localBot.clearLocalBots();
  try { localStorage.removeItem(ACCOUNTS_KEY); } catch { /* ignore */ }
  for (const store of ["chats", "media", "sync", "thumbs"]) {
    try { await clearStore(store); } catch { /* ignore */ }
  }
  for (const url of thumbUrls.values()) URL.revokeObjectURL(url);
  thumbUrls.clear();
  thumbInflight.clear();
  for (const f of fileUrls.values()) URL.revokeObjectURL(f.url);
  fileUrls.clear();
  fileInflight.clear();
  messageCache.clear();
  indexStatus = { running: false, chatId: null, mode: null, scanned: 0, added: 0, error: null, problems: [], detail: null, report: [], startedAt: null, finishedAt: null };
}

const accountBackend: Backend & {
  hasSession(): boolean;
  beginLogin(phone: string): Promise<{ isCodeViaApp: boolean; codeLength?: number }>;
  submitCode(code: string): Promise<{ needsPassword: boolean; hint?: string }>;
  submitPassword(password: string): Promise<void>;
  cancelLogin(): void;
  listAccounts(): { id: string; name: string; username: string | null; serverSync?: boolean }[];
  removeAccount(id: string): void;
  setAccountServerSync(id: string, enabled: boolean): Promise<void>;
  syncAccountToServer(id: string): Promise<void>;
  syncFromServer(): Promise<void>;
  addAccountSession(accountId: string, session: string, user: UserInfo | null): void;
  setPriorityChat(chatId: string | null): void;
  resetLocalData(): Promise<void>;
} = {
  async getStatus(): Promise<StatusResponse> {
    const connectedAccounts: { id: string; name: string; username: string | null; serverSync?: boolean }[] = [];
    for (const id of accountOrder) {
      const acc = accounts.get(id);
      if (!acc) continue;
      try {
        const c = await ensureClient(acc);
        if (c) {
          connectedAccounts.push({ id: acc.id, name: acc.user?.name || "Telegram user", username: acc.user?.username || null, serverSync: !!acc.serverSync });
        }
      } catch {
        /* not connected */
      }
    }
    const bots = localBot.listBots();
    const botAccounts = bots.map((b) => ({ id: `bot:${b.id}`, name: b.user?.name || "Telegram bot", username: b.user?.username || null }));
    const activeBot = localBot.getActiveBot();
    const botConnected = Boolean(activeBot);
    const botUser: UserInfo | null = activeBot?.user || null;

    const connected = connectedAccounts.length > 0 || botConnected;
    const primary = connectedAccounts[0];
    const primaryAcc = primary ? accounts.get(primary.id) : null;
    const primaryChatId = primaryAcc && primaryAcc.selectedChatIds.length ? primaryAcc.selectedChatIds[0] : null;
    const chatRow = primaryChatId ? await getChatRow(primary.id, primaryChatId) : null;
    const accountChat = primaryChatId ? { id: primaryChatId, title: chatRow?.title || "Telegram chat" } : null;

    // Parts of a split file with index > 0 are hidden. Index 0 is the one visible item.
    const allMedia = (await getAll<any>("media")).filter((r) => !(Number(r.splitIndex) > 0));
    const isBotRow = (r: any) => String(r.accountId || "").startsWith("bot:");
    const accountRows = allMedia.filter((r) => !isBotRow(r));
    const activeBotPrefix = activeBot ? `bot:${activeBot.id}` : null;
    const botRows = activeBotPrefix ? allMedia.filter((r) => r.accountId === activeBotPrefix) : [];
    let botChat: { id: string; title: string } | null = activeBot?.chat || null;
    if (activeBot && !botChat && botRows.length) {
      const latest = [...botRows].sort((a, b) => Number(b.date || 0) - Number(a.date || 0))[0];
      const composite = String(latest?.chatId || "");
      if (composite) botChat = { id: composite, title: latest.chatTitle || "Telegram chat" };
    }
    const chat = accountChat || botChat;

    const count = (rows: any[], kind: string) => rows.filter((r) => r.kind === kind).length;
    const totals = {
      total: accountRows.length + botRows.length,
      photos: count(accountRows, "photo") + count(botRows, "photo"),
      videos: count(accountRows, "video") + count(botRows, "video"),
      audios: count(accountRows, "audio") + count(botRows, "audio"),
      documents: count(accountRows, "document") + count(botRows, "document"),
      apks: count(accountRows, "apk") + count(botRows, "apk"),
      others: count(accountRows, "other") + count(botRows, "other"),
    };
    const indexed = (await getAll<any>("sync")).length > 0;
    const user = primary ? { id: primary.id, name: primary.name, username: primary.username } : (botUser ? botUser : null);
    return {
      connected,
      user,
      error: null,
      chat,
      index: { ...indexStatus },
      indexed,
      totals,
      accounts: [...connectedAccounts, ...botAccounts],
    };
  },

  async resetLocalData(): Promise<void> {
    await resetLocalAccountData();
  },

  async logout(): Promise<void> {
    // Logging out of this device must not remove the accounts saved on the server.
    serverSyncActive = false;
    lastPushedAccountsJson = null;
    if (serverPushTimer !== null) { clearTimeout(serverPushTimer); serverPushTimer = null; }
    for (const id of [...accountOrder]) removeAccountInternal(id);
    localBot.clearLocalBots();
    for (const url of thumbUrls.values()) URL.revokeObjectURL(url);
    thumbUrls.clear();
    thumbInflight.clear();
    for (const f of fileUrls.values()) URL.revokeObjectURL(f.url);
    fileUrls.clear();
    fileInflight.clear();
    messageCache.clear();
    await clearStore("chats");
    await clearStore("media");
    await clearStore("sync");
    await clearStore("thumbs");
  },

  async listChats(): Promise<ChatInfo[]> {
    const out: ChatInfo[] = [];
    for (const id of accountOrder) {
      const acc = accounts.get(id);
      if (!acc) continue;
      let c: TelegramClient;
      try { c = await ensureClient(acc); } catch { continue; }
      const dialogs = await dialogsForAccount(c);
      for (const d of dialogs as any[]) {
        if (d.isBot) continue;
        const ent = d.entity;
        if (ent && ent.migratedTo) continue;
        const entity = d.entity;
        const isSelf = d.isUser && entity?.id && acc.me?.id && String(entity.id) === String(acc.me.id);
        const title = isSelf ? "Saved Messages" : (d.title || d.name || "Telegram chat");
        const kind = d.isChannel ? "channel" : d.isGroup ? "group" : "private";
        const rawId = String(d.id);
        out.push({
          accountId: acc.id,
          accountName: acc.user?.name || "Telegram user",
          id: `${acc.id}:${rawId}`,
          title: acc.user && accountOrder.length > 1 ? `${title} — ${acc.user.name}` : title,
          kind,
          username: entity?.username ?? null,
          members: null,
        });
      }
    }
    return out;
  },

  async listStoredChats(): Promise<ChatInfo[]> {
    const rows = await getAll<any>("chats");
    const out: ChatInfo[] = [];
    for (const r of rows) {
      if (String(r.id ?? "").includes(":")) continue;
      const acc = accounts.get(r.accountId);
      out.push({
        accountId: r.accountId ?? null,
        accountName: acc?.user?.name || r.accountName || null,
        id: `${r.accountId}:${r.id}`,
        title: r.title || "Telegram chat",
        kind: r.kind || "group",
        username: r.username ?? null,
        members: null,
      });
    }
    const seen = new Set<string>();
    return out.filter((c) => {
      if (seen.has(c.id)) return false;
      seen.add(c.id);
      return true;
    });
  },

  async selectChat(chatId: string | null, title: string | null): Promise<void> {
    if (chatId === null || chatId === undefined || chatId === "") {
      for (const acc of accounts.values()) acc.selectedChatIds = [];
      saveAccountsToStorage();
      return;
    }
    const composite = String(chatId);
    const accountId = composite.split(":")[0];
    const rawChatId = composite.split(":").slice(1).join(":");
    const acc = accounts.get(accountId);
    if (!acc) return;
    if (!acc.selectedChatIds.includes(composite)) acc.selectedChatIds.push(composite);
    const existing = await getByKey<any>("chats", `${accountId}:${rawChatId}`);
    await put("chats", {
      key: `${accountId}:${rawChatId}`,
      accountId,
      id: rawChatId,
      title: title || existing?.title || "Telegram chat",
      kind: existing?.kind || "group",
      username: existing?.username ?? null,
      updatedAt: Date.now(),
    });
    saveAccountsToStorage();
  },

  async startIndex(mode: "sync" | "full"): Promise<IndexStatus> {
    if (indexStatus.running) return { ...indexStatus };
    if (!syncTask) {
      syncTask = runSync(mode).catch((e) => { throw e; }).finally(() => { syncTask = null; });
    }
    return { ...indexStatus };
  },

  async getIndexStatus(): Promise<IndexStatus> {
    return { ...indexStatus };
  },

  async getTimeline(): Promise<YearCount[]> {
    const rows = (await getAll<any>("media")).filter((r) => !(Number(r.splitIndex) > 0));
    const counts = new Map<string, number>();
    for (const r of rows) {
      const y = String(new Date(Number(r.date) * 1000).getFullYear());
      counts.set(y, (counts.get(y) || 0) + 1);
    }
    return Array.from(counts.entries()).map(([year, count]) => ({ year, count })).sort((a, b) => Number(b.year) - Number(a.year));
  },

  async queryMedia(params: URLSearchParams) {
    const accountFilter = params.get("account");
    const allowedAccounts = accountFilter && accountFilter !== "all" ? new Set(accountFilter.split(",").map((s) => s.trim()).filter(Boolean)) : null;
    const chatFilter = params.get("chat");

    const kind = params.get("kind");
    const fromRaw = params.get("from");
    const toRaw = params.get("to");
    const q = (params.get("q") || "").trim().toLowerCase();
    const cursor = Math.max(0, Math.floor(Number(params.get("cursor") || "0") || 0));

    let rows = (await getAll<any>("media")).filter((r) => !(Number(r.splitIndex) > 0));
    if (allowedAccounts) rows = rows.filter((r) => allowedAccounts.has(r.accountId));
    if (chatFilter && chatFilter !== "all") rows = rows.filter((r) => r.chatId === chatFilter);
    const knownKinds = ["photo", "video", "audio", "document", "apk", "other"];
    if (kind && knownKinds.includes(kind)) rows = rows.filter((r) => r.kind === kind);
    if (fromRaw) {
      const from = Number(fromRaw);
      if (Number.isFinite(from)) rows = rows.filter((r) => Number(r.date) >= Math.floor(from));
    }
    if (toRaw) {
      const to = Number(toRaw);
      if (Number.isFinite(to)) rows = rows.filter((r) => Number(r.date) <= Math.floor(to));
    }
    if (q) rows = rows.filter((r) => String(r.caption || "").toLowerCase().includes(q) || String(r.fileName || "").toLowerCase().includes(q));

    rows.sort((a, b) => Number(b.date) - Number(a.date) || Number(b.messageId) - Number(a.messageId));
    const total = rows.length;
    const hasMore = rows.length > cursor + PAGE_SIZE;
    const page = rows.slice(cursor, cursor + PAGE_SIZE);
    const items: MediaItem[] = page.map((r) => ({
      accountId: r.accountId ?? null,
      accountName: r.accountName ?? null,
      chatId: r.chatId ?? null,
      id: Number(r.messageId),
      messageId: Number(r.messageId),
      kind: r.kind,
      date: Number(r.date),
      caption: r.caption ?? null,
      width: r.width ?? null,
      height: r.height ?? null,
      duration: r.duration ?? null,
      size: r.size ?? null,
      groupedId: r.groupedId ?? null,
      mime: r.mime ?? null,
      fileName: r.fileName ?? null,
      fileId: null,
      thumbFileId: null,
    }));
    return { items, nextCursor: hasMore ? String(cursor + PAGE_SIZE) : null, total };
  },

  async thumbUrl(item: MediaItem): Promise<string | null> {
    const accountId = item.accountId || accountOrder[0];
    if (accountId && String(accountId).startsWith("bot:")) {
      const rawChat = String(item.chatId || "").split(":").pop() || "";
      if (!rawChat) return null;
      const botKey = `${accountId}:${rawChat}:${item.messageId}:thumb`;
      const savedUrl = thumbUrls.get(botKey);
      if (savedUrl) return savedUrl;
      const pendingThumb = thumbInflight.get(botKey);
      if (pendingThumb) return pendingThumb;
      const botTask = (async (): Promise<string | null> => {
        try {
          const cachedRow = await getByKey<any>("thumbs", `${accountId}:${rawChat}:${item.messageId}`);
          if (cachedRow?.blob) {
            const url = URL.createObjectURL(cachedRow.blob as Blob);
            thumbUrls.set(botKey, url);
            return url;
          }
          const row = await getByKey<any>("media", `${accountId}:${rawChat}:${item.messageId}`);
          let blob: Blob | null = null;
          if (row?.thumbFileId) {
            blob = await localBot.downloadFileById(String(accountId).slice(4), String(row.thumbFileId));
          }
          if (!blob && item.kind === "video") {
            await acquireThumbSlot();
            try { blob = await videoFramePreview(item); } finally { releaseThumbSlot(); }
          }
          if (!blob) return null;
          const url = URL.createObjectURL(blob);
          thumbUrls.set(botKey, url);
          try { await put("thumbs", { key: `${accountId}:${rawChat}:${item.messageId}`, accountId, chatId: `${accountId}:${rawChat}`, messageId: item.messageId, blob, mime: "image/jpeg" }); } catch { /* ignore */ }
          return url;
        } catch (e) {
          console.error("bot thumb failed", e);
          return null;
        }
      })();
      thumbInflight.set(botKey, botTask);
      try { return await botTask; } finally { thumbInflight.delete(botKey); }
    }
    const acc = accountId ? accounts.get(accountId) : null;
    if (!acc) return null;
    const all = await getAll<any>("media");
    const row = item.chatId ? all.find((r) => r.accountId === accountId && r.chatId === item.chatId && Number(r.messageId) === item.messageId) : all.find((r) => r.accountId === accountId && Number(r.messageId) === item.messageId);
    const resolvedChatId = item.chatId || row?.chatId;
    if (!resolvedChatId) return null;
    const compositeChatId = resolvedChatId as string;
    const keyChatId = resolvedChatId;
    const key = `${accountId}:${keyChatId}:${item.messageId}:thumb`;
    const cached = thumbUrls.get(key);
    if (cached) return cached;
    const running = thumbInflight.get(key);
    if (running) return running;
    const task = (async (): Promise<string | null> => {
      try {
        const cachedRow = await getByKey<any>("thumbs", `${accountId}:${resolvedChatId}:${item.messageId}`);
        if (cachedRow?.blob) {
          const url = URL.createObjectURL(cachedRow.blob as Blob);
          thumbUrls.set(key, url);
          return url;
        }
      } catch { /* ignore */ }
      try { await fetchMessagesBatch(accountId, compositeChatId, [item.messageId]); } catch (e) { console.error("thumb fetch failed", e); return null; }
      const msg = getCachedMessage(accountId, compositeChatId, item.messageId);
      if (!msg) return null;
      const c = await ensureClient(acc);
      const chosen = pickThumbSize(msg);
      let blob: Blob | null = null;
      if (chosen) {
        await acquireThumbSlot();
        let buf: any;
        try {
          buf = await c.downloadMedia(msg, { thumb: chosen });
        } finally {
          releaseThumbSlot();
        }
        if (buf && (buf as any).length > 0) blob = new Blob([buf as any], { type: "image/jpeg" });
      }
      if (!blob && item.kind === "video") {
        await acquireThumbSlot();
        try { blob = await videoFramePreview(item); } finally { releaseThumbSlot(); }
      }
      if (!blob) return null;
      const url = URL.createObjectURL(blob);
      thumbUrls.set(key, url);
      try { await put("thumbs", { key: `${accountId}:${resolvedChatId}:${item.messageId}`, accountId, chatId: resolvedChatId, messageId: item.messageId, blob, mime: "image/jpeg" }); } catch { /* ignore */ }
      return url;
    })();
    thumbInflight.set(key, task);
    try { return await task; } finally { thumbInflight.delete(key); }
  },

  async fileUrl(item: MediaItem, onProgress?: (loaded: number, total: number | null) => void): Promise<string> {
    const accountId = item.accountId || accountOrder[0];
    if (accountId && String(accountId).startsWith("bot:")) {
      const rawChat = String(item.chatId || "").split(":").pop() || "";
      if (!rawChat) throw new AppError("NOT_FOUND", "This item is not available anymore.", 404);
      const botRow = await getByKey<any>("media", `${accountId}:${rawChat}:${item.messageId}`);
      if (!botRow) throw new AppError("NOT_FOUND", "This item is not available anymore.", 404);
      const botKey = `${accountId}:${botRow.chatId}:${item.messageId}`;
      const cachedFile = fileUrls.get(botKey);
      if (cachedFile) return cachedFile.url;
      const pendingFile = fileInflight.get(botKey);
      if (pendingFile) { const r = await pendingFile; return r.url; }
      const botFileTask = (async () => {
        const mime = String(botRow.mime || item.mime || (botRow.kind === "photo" ? "image/jpeg" : botRow.kind === "video" ? "video/mp4" : "application/octet-stream"));
        const total = Number(botRow.size || 0) || null;
        onProgress?.(0, total);
        let blob: Blob;
        if (botRow.splitGroup) {
          // Join the parts of a split file into one Blob, in part order.
          const rows = await splitPartRows(String(accountId), String(botRow.chatId), String(botRow.splitGroup));
          const pieces: BlobPart[] = [];
          let loaded = 0;
          for (const r of rows) {
            if (!r.fileId) throw new AppError("NO_FILE", "This item cannot be downloaded.", 404);
            const piece = await localBot.downloadFileById(String(accountId).slice(4), String(r.fileId), Number(r.splitBytes || r.size || 0) || null);
            pieces.push(piece);
            loaded += piece.size;
            onProgress?.(loaded, total || loaded);
          }
          if (!pieces.length) throw new AppError("EMPTY_FILE", "Telegram returned an empty file.", 502);
          blob = new Blob(pieces, { type: mime });
        } else {
          if (!botRow.fileId) throw new AppError("NO_FILE", "This item cannot be downloaded.", 404);
          blob = await localBot.downloadFileById(String(accountId).slice(4), String(botRow.fileId), total);
          onProgress?.(blob.size, blob.size);
        }
        const typed = blob.type ? blob : new Blob([blob], { type: mime });
        const url = URL.createObjectURL(typed);
        const result = { url, blob: typed, name: String(botRow.splitName || `${botRow.kind}-${botRow.messageId}${extFor({ ...item, ...botRow } as MediaItem)}`), mime, accountId };
        fileUrls.set(botKey, result);
        return result;
      })();
      fileInflight.set(botKey, botFileTask);
      try { const r = await botFileTask; return r.url; } finally { fileInflight.delete(botKey); }
    }
    const acc = accountId ? accounts.get(accountId) : null;
    if (!acc) throw new AppError("NOT_CONNECTED", "Connect your Telegram account first.", 401);
    const all = await getAll<any>("media");
    const row = item.chatId ? all.find((r) => r.accountId === accountId && r.chatId === item.chatId && Number(r.messageId) === item.messageId) : all.find((r) => r.accountId === accountId && Number(r.messageId) === item.messageId);
    if (!row) throw new AppError("NOT_FOUND", "This item is not available anymore.", 404);
    const compositeChatId = (item.chatId || row.chatId) as string;
    if (item.kind === "video") {
      let size = Number(row.size || item.size || 0);
      let duration = Number(row.duration || item.duration || 0);
      let mime = item.mime || row.mime || "video/mp4";
      if (!(size > 0) || !(duration > 0)) {
        try {
          await fetchMessagesBatch(accountId, compositeChatId, [item.messageId]);
        } catch {
          /* ignore: the stream path below reports the real error */
        }
        const msg = getCachedMessage(accountId, compositeChatId, item.messageId);
        const doc = msg?.media?.document || msg?.document;
        if (doc) {
          const docSize = Number(doc.size || 0);
          if (!(size > 0) && docSize > 0) size = docSize;
          const vattr = (doc.attributes || []).find((a: any) => a?.className === "DocumentAttributeVideo");
          if (!(duration > 0) && vattr?.duration) duration = Number(vattr.duration);
          if (doc.mimeType) mime = String(doc.mimeType);
          if (size > 0 || duration > 0) {
            try {
              await put("media", { ...row, size: size > 0 ? size : row.size, duration: duration > 0 ? duration : row.duration, mime });
            } catch {
              /* ignore */
            }
          }
        }
      }
      const workerReady = await prepareVideoStream();
      if (size > 0 && workerReady) {
        streamErrors.delete(streamKey(String(accountId), compositeChatId, item.messageId));
        const params = new URLSearchParams({
          account: String(accountId),
          chat: compositeChatId,
          id: String(item.messageId),
          mime,
          size: String(size),
        });
        if (duration > 0) params.set("duration", String(duration));
        return `__tgstream/video?${params.toString()}`;
      }
      console.warn("CG stream: using the full download instead.", { workerReady, size });
    }
    const key = `${accountId}:${row.chatId}:${item.messageId}`;
    const cached = fileUrls.get(key);
    if (cached) return cached.url;
    const running = fileInflight.get(key);
    if (running) { const r = await running; return r.url; }
    const task = (async () => {
      const partRows = row.splitGroup ? await splitPartRows(accountId, compositeChatId, String(row.splitGroup)) : [row];
      const partIds = partRows.map((r) => Number(r.messageId));
      await fetchMessagesBatch(accountId, compositeChatId, partIds);
      const msgs = partIds.map((id) => getCachedMessage(accountId, compositeChatId, id)).filter(Boolean);
      if (!msgs.length) throw new AppError("NOT_FOUND", "This item is not available anymore.", 404);
      const c = await ensureClient(acc);
      const mime = item.mime || row.mime || (item.kind === "photo" ? "image/jpeg" : item.kind === "video" ? "video/mp4" : "application/octet-stream");
      const total = Number(row.size || item.size || 0) || null;
      let blob: Blob;
      if (item.kind === "video" || msgs.length > 1) {
        const parts: BlobPart[] = [];
        let loaded = 0;
        onProgress?.(0, total);
        const writer = {
          write(data: any) {
            const u8 = data instanceof Uint8Array ? data : new Uint8Array(data);
            parts.push(u8.slice());
            loaded += u8.length;
            onProgress?.(loaded, total || loaded);
          },
          close() {},
          abort() {},
        };
        // Split files are downloaded part by part and joined into one Blob.
        for (const msg of msgs) await c.downloadMedia(msg, { outputFile: writer as any });
        if (!loaded) throw new AppError("EMPTY_FILE", "Telegram returned an empty file.", 502);
        blob = new Blob(parts, { type: mime });
      } else {
        const buf = await c.downloadMedia(msgs[0]);
        if (!buf || (buf as any).length === 0) throw new AppError("EMPTY_FILE", "Telegram returned an empty file.", 502);
        blob = new Blob([buf as any], { type: mime });
      }
      const url = URL.createObjectURL(blob);
      const result = { url, blob, name: String(row.splitName || `${item.kind}-${item.messageId}${extFor(item)}`), mime, accountId };
      fileUrls.set(key, result);
      return result;
    })();
    fileInflight.set(key, task);
    try { const r = await task; return r.url; } finally { fileInflight.delete(key); }
  },

  canStreamFile(item: MediaItem): boolean {
    const accountId = item.accountId || accountOrder[0];
    return Boolean(accountId && !String(accountId).startsWith("bot:") && accounts.has(accountId));
  },

  streamError(item: MediaItem): string | null {
    const accountId = item.accountId || accountOrder[0];
    if (!accountId || !item.chatId) return null;
    return streamErrors.get(streamKey(String(accountId), String(item.chatId), item.messageId)) ?? null;
  },

  async streamFile(item: MediaItem, writer: any, signal?: AbortSignal): Promise<void> {
    const accountId = item.accountId || accountOrder[0];
    if (accountId && String(accountId).startsWith("bot:")) throw new AppError("NOT_SUPPORTED", "Use the download link.", 400);
    const acc = accountId ? accounts.get(accountId) : null;
    if (!acc) throw new AppError("NOT_CONNECTED", "Connect your Telegram account first.", 401);
    const all = await getAll<any>("media");
    const row = item.chatId ? all.find((r) => r.accountId === accountId && r.chatId === item.chatId && Number(r.messageId) === item.messageId) : all.find((r) => r.accountId === accountId && Number(r.messageId) === item.messageId);
    if (!row) throw new AppError("NOT_FOUND", "This item is not available anymore.", 404);
    const compositeChatId = (item.chatId || row.chatId) as string;
    const partRows = row.splitGroup ? await splitPartRows(accountId, compositeChatId, String(row.splitGroup)) : [row];
    const partIds = partRows.map((r) => Number(r.messageId));
    await fetchMessagesBatch(accountId, compositeChatId, partIds);
    const msgs = partIds.map((id) => getCachedMessage(accountId, compositeChatId, id)).filter(Boolean);
    if (!msgs.length) throw new AppError("NOT_FOUND", "This item is not available anymore.", 404);
    const c = await ensureClient(acc);
    for (const msg of msgs) await c.downloadMedia(msg, { outputFile: writer as any, signal });
  },

  async saveFile(item: MediaItem): Promise<void> {
    const name = item.fileName || `${item.kind}-${item.messageId}${extFor(item)}`;
    if (typeof window !== "undefined" && "showSaveFilePicker" in window) {
      try {
        const handle = await (window as any).showSaveFilePicker({ suggestedName: name });
        const writable = await handle.createWritable();
        const writer = {
          write(data: any) { return writable.write(data instanceof Uint8Array ? data : new Uint8Array(data)); },
          close() { return writable.close(); },
          abort() { return writable.abort(); },
        };
        try { await this.streamFile!(item, writer); return; }
        catch (e) { try { await writable.abort(); } catch { /* ignore */ } throw e; }
      } catch (e: any) {
        if (e && e.name === "AbortError") return;
      }
    }
    const url = await this.fileUrl(item);
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
  },

  async prefetchMessages(items: MediaItem[]): Promise<void> {
    const all = await getAll<any>("media");
    for (const item of items) {
      const accountId = item.accountId || accountOrder[0];
      if (!accountId) continue;
      const row = item.chatId ? all.find((r) => r.accountId === accountId && r.chatId === item.chatId && Number(r.messageId) === item.messageId) : all.find((r) => r.accountId === accountId && Number(r.messageId) === item.messageId);
      const resolvedChatId = item.chatId || row?.chatId;
      if (!resolvedChatId) continue;
      const compositeChatId = resolvedChatId as string;
      let ids = [item.messageId];
      if (row?.splitGroup) {
        try {
          const sibs = await splitPartRows(String(accountId), compositeChatId, String(row.splitGroup));
          if (sibs.length) ids = sibs.map((r) => Number(r.messageId));
        } catch { /* ignore */ }
      }
      try { await fetchMessagesBatch(accountId, compositeChatId, ids); } catch { /* ignore */ }
    }
  },

  async clearFileCache(): Promise<void> {
    for (const f of fileUrls.values()) URL.revokeObjectURL(f.url);
    fileUrls.clear();
    fileInflight.clear();
  },

  hasSession(): boolean {
    return accounts.size > 0;
  },

  setPriorityChat(chatId: string | null): void {
    setPriorityChatId(chatId);
  },

  async beginLogin(phone: string): Promise<{ isCodeViaApp: boolean; codeLength?: number }> {
    const c = new TelegramClient(new StringSession(""), API_ID, API_HASH, { connectionRetries: 3 });
    await c.connect();
    const result = await c.sendCode({ apiId: API_ID, apiHash: API_HASH }, phone.trim());
    const tempId = `pending:${Date.now()}`;
    const acc: Account = {
      id: tempId,
      session: "",
      user: null,
      selectedChatIds: [],
      serverSync: false,
      client: null,
      me: null,
      loginClient: c,
      loginPhone: phone.trim(),
      loginHash: result.phoneCodeHash,
      needsPassword: false,
      passwordHint: "",
    };
    accounts.set(tempId, acc);
    accountOrder.push(tempId);
    return { isCodeViaApp: result.isCodeViaApp, codeLength: (result as any).length };
  },

  async submitCode(code: string): Promise<{ needsPassword: boolean; hint?: string }> {
    const pending = accountOrder.map((id) => accounts.get(id)).find((a) => a && a.loginClient);
    if (!pending || !pending.loginClient) throw new AppError("NOT_CONNECTED", "Start login again.", 400);
    const c = pending.loginClient;
    const run = async () => {
      try {
        const auth = await c.invoke(new Api.auth.SignIn({
          phoneNumber: pending.loginPhone,
          phoneCodeHash: pending.loginHash,
          phoneCode: code.trim(),
        }));
        if (auth instanceof Api.auth.Authorization) {
          pending.me = auth.user;
          pending.client = c;
          pending.session = String(c.session.save());
          pending.user = toUserInfo(auth.user);
          const realId = String(auth.user.id);
          accounts.delete(pending.id);
          const idx = accountOrder.indexOf(pending.id);
          if (idx >= 0) accountOrder[idx] = realId;
          pending.id = realId;
          accounts.set(realId, pending);
          pending.loginClient = null;
          saveAccountsToStorage();
          return { needsPassword: false };
        }
        throw new AppError("LOGIN_FAILED", "Telegram did not complete the login. Try again.", 400);
      } catch (e: any) {
        if (e?.errorMessage === "SESSION_PASSWORD_NEEDED" || e?.message?.includes("SESSION_PASSWORD_NEEDED")) {
          pending.needsPassword = true;
          try {
            const pwd = await c.invoke(new Api.account.GetPassword());
            pending.passwordHint = (pwd as any)?.hint || "";
          } catch { /* ignore */ }
          return { needsPassword: true, hint: pending.passwordHint };
        }
        throw new AppError("LOGIN_FAILED", e?.message || "The code is not valid. Try again.", 400);
      }
    };
    return withTimeout(run(), 30000, "Login took too long. Check the code and try again.");
  },

  async submitPassword(password: string): Promise<void> {
    const pending = accountOrder.map((id) => accounts.get(id)).find((a) => a && a.loginClient);
    if (!pending || !pending.loginClient) throw new AppError("NOT_CONNECTED", "Start login again.", 400);
    const c = pending.loginClient;
    let capturedError: any = null;
    const run = async () => {
      try {
        const user = await c.signInWithPassword({ apiId: API_ID, apiHash: API_HASH }, {
          password: async () => password,
          onError: async (err: any) => {
            capturedError = err;
            return true;
          },
        });
        return user;
      } catch (e: any) {
        if (capturedError) throw capturedError;
        throw e;
      }
    };
    let user: any;
    try {
      user = await withTimeout(run(), 30000, "Login took too long. Check your 2-step password and try again.");
    } catch (e: any) {
      const msg = e?.errorMessage || e?.message || "";
      if (/PASSWORD_HASH_INVALID|wrong password/i.test(msg)) {
        throw new AppError("LOGIN_FAILED", "The 2-step password is wrong. Try again.", 400);
      }
      if (/AUTH_USER_CANCEL/i.test(msg)) {
        throw new AppError("LOGIN_FAILED", capturedError?.errorMessage || capturedError?.message || "The 2-step password is wrong. Try again.", 400);
      }
      throw new AppError("LOGIN_FAILED", msg || "Could not sign in. Try again.", 400);
    }
    pending.me = user;
    pending.client = c;
    pending.session = String(c.session.save());
    pending.user = toUserInfo(user);
    const realId = String((user as any).id);
    accounts.delete(pending.id);
    const idx = accountOrder.indexOf(pending.id);
    if (idx >= 0) accountOrder[idx] = realId;
    pending.id = realId;
    accounts.set(realId, pending);
    pending.loginClient = null;
    pending.needsPassword = false;
    saveAccountsToStorage();
  },

  cancelLogin(): void {
    for (const id of [...accountOrder]) {
      const acc = accounts.get(id);
      if (acc && acc.loginClient) {
        try { acc.loginClient.disconnect(); } catch { /* ignore */ }
        accounts.delete(id);
        const idx = accountOrder.indexOf(id);
        if (idx >= 0) accountOrder.splice(idx, 1);
      }
    }
    saveAccountsToStorage();
  },

  listAccounts(): { id: string; name: string; username: string | null; serverSync?: boolean }[] {
    return accountOrder.map((id) => accounts.get(id)).filter(Boolean).map((a) => ({ id: a!.id, name: a!.user?.name || "Telegram user", username: a!.user?.username || null, serverSync: a!.serverSync }));
  },

  removeAccount(id: string): void {
    removeAccountInternal(id);
  },

  // Accounts are always saved to the signed-in site account when possible.
  async setAccountServerSync(id: string, enabled: boolean): Promise<void> {
    const acc = accounts.get(id);
    if (!acc) return;
    acc.serverSync = enabled;
    saveAccountsToStorage();
  },

  async syncAccountToServer(_id: string): Promise<void> {
    await pushAccountsToServer();
  },

  async syncFromServer(): Promise<void> {
    await loadAccountsFromServer();
  },

  addAccountSession(accountId: string, session: string, user: UserInfo | null): void {
    if (accounts.has(accountId)) return;
    accounts.set(accountId, { id: accountId, session, user, selectedChatIds: [], serverSync: false, client: null, me: null, loginClient: null, loginPhone: "", loginHash: "", needsPassword: false, passwordHint: "" });
    accountOrder.push(accountId);
    saveAccountsToStorage();
  },
};

function extFor(item: MediaItem): string {
  const fromName = item.fileName || "";
  const dot = fromName.lastIndexOf(".");
  const ext = dot >= 0 ? fromName.slice(dot).toLowerCase() : "";
  if (/^\.[a-z0-9]{1,5}$/.test(ext)) return ext;
  const map: Record<string, string> = {
    "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp", "image/gif": ".gif",
    "video/mp4": ".mp4", "video/webm": ".webm", "video/quicktime": ".mov", "video/x-matroska": ".mkv",
  };
  return map[(item.mime || "").toLowerCase()] || (item.kind === "photo" ? ".jpg" : ".mp4");
}

export function setPriorityChatId(chatId: string | null): void {
  priorityChatId = chatId;
}

const BIG_UPLOAD_THRESHOLD = 10 * 1024 * 1024;

// Send one file (a whole file or one part) to a chat. Small files use sendFile.
// Large files (> 10 MB) upload in 512 KB pieces with resumable checkpointing.
// When readSlice is provided (Android SAF range bridge), parts are read on demand from disk
// without ever loading the whole file into WebView RAM.
async function sendAccountFileWithProgress(
  c: TelegramClient,
  entity: any,
  file: File,
  caption: string,
  onProgress?: (loaded: number, total: number) => void,
  signal?: AbortSignal,
  resume?: { key: string; record: backupResume.ResumeRecord; partIndex?: number },
  readSliceOverride?: (offset: number, length: number) => Promise<Uint8Array>,
  explicitSize?: number,
): Promise<void> {
  if (signal?.aborted) throw new Error("Cancelled.");
  const size = typeof explicitSize === "number" && explicitSize >= 0 ? explicitSize : file.size;
  const displayName = file.name || "file";
  if (size <= BIG_UPLOAD_THRESHOLD) {
    let uploadFile: File = file;
    if (readSliceOverride && file.size === 0 && size > 0) {
      const data = await readSliceOverride(0, size);
      uploadFile = new File([data as BlobPart], displayName, { type: file.type || "" });
    }
    await c.sendFile(entity, {
      file: uploadFile,
      forceDocument: true,
      caption,
      progressCallback: (p: number) => onProgress?.(Math.min(size, p * size), size),
    });
    if (signal?.aborted) throw new Error("Cancelled.");
    onProgress?.(size, size);
    return;
  }
  const raw = c as any;
  const dcId = Number(raw.session?.dcId || 2);
  let partSize = 512 * 1024;
  let maxParts = 4000;
  try {
    maxParts = Number(await raw._files.maxUploadParts()) || 4000;
  } catch {
    /* keep the default */
  }
  const totalParts = Math.max(1, Math.ceil(size / partSize));
  const readSlice = readSliceOverride
    ? async (offset: number, length: number) => {
        const u8 = await readSliceOverride(offset, length);
        return Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength);
      }
    : async (offset: number, length: number) => Buffer.from(await file.slice(offset, offset + length).arrayBuffer());
  const partIndex = resume?.partIndex ?? 0;

  // Resume support: ONLY active when resume tracking is enabled.
  // In Fast upload mode (`resume` is undefined), skip bitsets, storage writes, and listeners completely.
  const rec = resume?.record || null;
  let savedUpload = rec && rec.upload ? rec.upload : null;
  if (
    savedUpload &&
    (savedUpload.partSize !== partSize ||
      savedUpload.partCount !== totalParts ||
      (savedUpload.partIndex !== undefined && savedUpload.partIndex !== partIndex) ||
      (savedUpload.dcId !== undefined && savedUpload.dcId !== dcId))
  ) {
    savedUpload = null; // mismatched layout, part index, or DC; start this part fresh
  }
  let fileId: any = savedUpload ? bigInt(savedUpload.fileId) : helpers.generateRandomLong(true);
  let bits: Uint8Array | null = resume
    ? savedUpload
      ? backupResume.base64ToBits(savedUpload.bits, totalParts)
      : backupResume.newBits(totalParts)
    : null;
  let doneParts = bits && savedUpload ? backupResume.countBits(bits, totalParts) : 0;
  if (bits && savedUpload && doneParts > 0) {
    onProgress?.(Math.min(size, backupResume.doneBytesFor(bits, totalParts, partSize, size)), size);
  } else {
    onProgress?.(0, size);
  }

  // Fully asynchronous fire-and-forget checkpointing: never blocks uploads waiting for storage ack.
  // Forces immediate flush only on background hide, cancel, or error.
  let lastPersist = 0;
  const writeUploadAsync = (flushNow = false) => {
    if (!resume || !bits) return;
    lastPersist = Date.now();
    resume.record.upload = {
      fileId: String(fileId),
      partSize,
      partCount: totalParts,
      bits: backupResume.bitsToBase64(bits),
      doneCount: doneParts,
      partIndex,
      dcId,
    };
    backupResume.writeResume(resume.key, resume.record, flushNow);
  };
  const writeUploadNow = (flushNow = true) => writeUploadAsync(flushNow);
  const persistUpload = () => {
    if (!resume) return;
    if (Date.now() - lastPersist < 3000) return;
    writeUploadAsync(false);
  };

  // Flush progress immediately when Android backgrounds or discards the tab.
  const onFlush = () => writeUploadAsync(true);
  const onVis = () => {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") writeUploadAsync(true);
  };
  if (resume && typeof window !== "undefined") {
    window.addEventListener("pagehide", onFlush);
    document.addEventListener("visibilitychange", onVis);
  }

  try {
    // Track an initial record asynchronously (never stalls upload start).
    if (resume && !savedUpload) writeUploadAsync(false);

    let attempt = 0;
    // eslint-disable-next-line no-constant-condition
    while (true) {
      attempt += 1;
      const uploader = new FileUploader(raw._files, {
        fileId,
        size,
        partSize,
        dcId,
        // Fast mode uses teleproto's full 4 MB budget (8 x 512 KB); resumable keeps 6 x 512 KB.
        maxInflight: resume ? 6 : 8,
        read: readSlice,
        signal,
        onPart: () => {
          doneParts += 1;
          onProgress?.(Math.min(size, (doneParts / totalParts) * size), size);
        },
      } as any);
      if (bits) {
        // Seed previously completed parts directly via origOnPartOk (no redundant storage writes).
        const origOnPartOk = uploader.parts.onPartOk.bind(uploader.parts);
        for (let i = 0; i < totalParts; i += 1) {
          if (!backupResume.hasBit(bits, i)) continue;
          const offset = i * partSize;
          const partSizeI = Math.min(partSize, size - offset);
          try {
            origOnPartOk({ id: i, offset, size: partSizeI }, partSizeI);
          } catch {
            /* ignore */
          }
        }
        // Patch onPartOk to record newly completed part ids asynchronously.
        uploader.parts.onPartOk = (part: any, received: number) => {
          origOnPartOk(part, received);
          if (bits) backupResume.setBit(bits, part.id);
          persistUpload();
        };
        doneParts = backupResume.countBits(bits, totalParts);
        onProgress?.(Math.min(size, backupResume.doneBytesFor(bits, totalParts, partSize, size)), size);
      }

      try {
        await uploader.run();
      } catch (e) {
        if (resume) writeUploadNow(true);
        if (signal?.aborted) throw new Error("Cancelled.");
        throw e;
      }
      if (signal?.aborted) {
        if (resume) writeUploadNow(true);
        throw new Error("Cancelled.");
      }

      // Queue final async checkpoint with all bits (cleared right after SendMedia succeeds).
      if (resume) writeUploadAsync(false);

      const input = new Api.InputFileBig({ id: fileId, parts: uploader.partCount, name: displayName });
      try {
        rememberUpload(input, {
          fileId,
          size,
          partSize,
          partCount: uploader.partCount,
          isBig: uploader.isBig,
          dcId,
          open: async () => ({ read: readSlice, close: async () => {} }),
        });
      } catch {
        /* only needed for a retry after a file move */
      }
      const peer = await raw.getInputEntity(entity);
      const attrs = utils.getAttributes(displayName as any, {
        attributes: null,
        mimeType: undefined,
        forceDocument: true,
        voiceNote: false,
        videoNote: false,
        supportsStreaming: false,
        thumb: null,
      } as any);
      const media = new Api.InputMediaUploadedDocument({
        file: input,
        mimeType: attrs.mimeType,
        attributes: attrs.attrs,
        forceFile: true,
      } as any);
      if (signal?.aborted) {
        if (resume) writeUploadNow(true);
        throw new Error("Cancelled.");
      }
      try {
        await c.invoke(new Api.messages.SendMedia({ peer, message: caption, media } as any));
      } catch (e: any) {
        if (signal?.aborted) {
          if (resume) writeUploadNow(true);
          throw new Error("Cancelled.");
        }
        const msg = String(e?.errorMessage || e?.message || "");
        // If Telegram no longer has the uploaded parts (expired session / dropped),
        // retry this file/part once with a fresh fileId.
        if (attempt === 1 && /FILE_PART|INPUT_FILE_INVALID/i.test(msg)) {
          fileId = helpers.generateRandomLong(true);
          if (resume) {
            bits = backupResume.newBits(totalParts);
            resume.record.upload = null;
            backupResume.writeResume(resume.key, resume.record, false);
          } else {
            bits = null;
          }
          doneParts = 0;
          continue;
        }
        if (resume) writeUploadNow(true);
        throw e;
      }
      if (signal?.aborted) throw new Error("Cancelled.");
      onProgress?.(size, size);
      break;
    }
  } finally {
    if (resume && typeof window !== "undefined") {
      window.removeEventListener("pagehide", onFlush);
      document.removeEventListener("visibilitychange", onVis);
    }
  }
}

// Send a backup file. Files over ACCOUNT_PART_SIZE are split into parts with a caption marker.
// The gallery joins the parts again and plays or downloads them as one file.
// The signal cancels this file only.
export async function sendBackupFile(
  chatId: string,
  file: File,
  accountId?: string | null,
  onProgress?: (loaded: number, total: number) => void,
  signal?: AbortSignal,
  resumeKey?: string,
  readSlice?: (offset: number, length: number) => Promise<Uint8Array>,
  explicitSize?: number,
): Promise<void> {
  if (signal?.aborted) throw new Error("Cancelled.");
  const derived = chatId.includes(":") ? chatId.split(":")[0] : null;
  const chosen = accountId || derived || accountOrder[0];
  const acc = chosen ? accounts.get(chosen) : null;
  if (!acc) throw new AppError("NOT_CONNECTED", "Connect your Telegram account first.", 401);
  const c = await ensureClient(acc);
  const rawChatId = chatId.includes(":") ? chatId.split(":").slice(1).join(":") : chatId;
  const entity = await resolveEntity(acc, rawChatId);
  const total = typeof explicitSize === "number" && explicitSize >= 0 ? explicitSize : file.size;
  const displayName = file.name || "file";
  // Resume journal for this file.
  const rKey = resumeKey || null;
  let rec: backupResume.ResumeRecord | null = rKey ? backupResume.readResume(rKey) : null;
  if (rec && !backupResume.matchesResume(rec, "account", chatId, accountId || null)) {
    rec = null;
  }
  // Normal single file (no split).
  if (total <= ACCOUNT_PART_SIZE) {
    const initialDone = rec && !rec.split ? backupResume.computeUploadedBytes(rec) : 0;
    onProgress?.(initialDone, total);
    const baseRec: backupResume.ResumeRecord = rec && !rec.split
      ? { ...rec, fileName: displayName, totalSize: total }
      : { version: 1, updatedAt: Date.now(), mode: "account", chatId, accountId: accountId || null, fileName: displayName, totalSize: total, uploadedBytes: 0, split: null, partsDone: 0, upload: null };
    const resumeObj = rKey ? { key: rKey, record: baseRec, partIndex: 0 } : undefined;
    if (resumeObj && !rec) backupResume.writeResume(rKey!, resumeObj.record);
    await sendAccountFileWithProgress(c, entity, file, displayName, onProgress, signal, resumeObj, readSlice, total);
    if (rKey) backupResume.clearResume(rKey);
    return;
  }
  const mime = file.type || guessMimeFromName(displayName);
  const count = Math.ceil(total / ACCOUNT_PART_SIZE);
  // Split marker: reuse a saved group and in-flight part progress if the file layout matches.
  const savedSplit = rec && rec.split;
  if (
    rec &&
    savedSplit &&
    savedSplit.count === count &&
    savedSplit.totalSize === total &&
    savedSplit.partSize === ACCOUNT_PART_SIZE &&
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
      mode: "account",
      chatId,
      accountId: accountId || null,
      fileName: displayName,
      totalSize: total,
      uploadedBytes: 0,
      split: { group, count, totalSize: total, partSize: ACCOUNT_PART_SIZE, mime, name: displayName },
      partsDone: 0,
      upload: null,
    };
    if (rKey) backupResume.writeResume(rKey, rec);
  }
  const group = rec.split!.group;
  const startPart = Math.max(0, Math.min(count, rec.partsDone || 0));
  for (let i = startPart; i < count; i += 1) {
    if (signal?.aborted) throw new Error("Cancelled.");
    const start = i * ACCOUNT_PART_SIZE;
    const end = Math.min(total, start + ACCOUNT_PART_SIZE);
    const partLen = end - start;
    const partName = partFileName(displayName, i, count);
    const partStub = readSlice
      ? new File([], partName, { type: mime })
      : new File([file.slice(start, end)], partName, { type: mime });
    const partReadSlice = readSlice
      ? (offset: number, length: number) => readSlice(start + offset, length)
      : undefined;
    const marker = makeSplitCaption({ group, index: i, count, totalSize: total, partSize: ACCOUNT_PART_SIZE, mime, name: displayName });
    // Keep rec.upload when resuming this exact split part; only reset if it belongs to a different part.
    if (rec.upload && rec.upload.partIndex !== undefined && rec.upload.partIndex !== i) {
      rec.upload = null;
      if (rKey) backupResume.writeResume(rKey, rec);
    }
    await sendAccountFileWithProgress(
      c,
      entity,
      partStub,
      marker,
      (loaded) => onProgress?.(Math.min(total, start + loaded), total),
      signal,
      rKey ? { key: rKey, record: rec, partIndex: i } : undefined,
      partReadSlice,
      partLen,
    );
    if (signal?.aborted) throw new Error("Cancelled.");
    rec.partsDone = i + 1;
    rec.upload = null;
    if (rKey) backupResume.writeResume(rKey, rec);
    onProgress?.(end, total);
  }
  if (rKey) backupResume.clearResume(rKey);
}

export { accountBackend };
export default accountBackend;