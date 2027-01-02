"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Spinner from "../../../components/Spinner";
import { backend } from "../backend";
import { sendBackupFile } from "../account";
import * as localBot from "../localBot";
import { isBackupDue, localDayKey, scheduledForDay } from "../backupSchedule";
import * as backupResume from "../backupResume";
import * as backupNotify from "../backupNotify";
import * as bgKeepAlive from "../backgroundKeepAlive";
import type { ChatInfo, StatusResponse } from "../types";

function formatBytesShort(bytes: number): string {
  const b = Math.max(0, Number(bytes) || 0);
  if (b >= 1024 * 1024 * 1024) return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  const mb = b / (1024 * 1024);
  return `${mb >= 100 ? Math.round(mb) : mb.toFixed(1)} MB`;
}

type BotStatus = { connected: boolean; user: { id: string; name: string; username: string | null } | null; chat: { id: string; title: string } | null; stale: boolean };

type UploadResult = { name: string; ok: boolean; error: string };

type FileEntry = { file: File; parent: any; name: string };

type BackupMode = "bot" | "account";
type BackupAction = "delete" | "keep";

// "delete" = back up and delete from this device (default). "keep" = only back up.
function deleteAfterBackup(): boolean {
  try {
    return localStorage.getItem("backup_action") !== "keep";
  } catch {
    return true;
  }
}

function mbText(bytes: number): string {
  const v = Math.max(0, Number(bytes) || 0) / (1024 * 1024);
  return v >= 100 ? String(Math.round(v)) : v.toFixed(1);
}

type AndroidFolder = { id: string; name: string; hasRead?: boolean; hasWrite?: boolean };
type AndroidFile = { docId: string; name: string; relPath: string; size: number; mtime: number; mime: string };

// One target chat per folder. The top backup chat is the default.
type FolderChat = { id: string; title: string };
type FolderChatMap = Record<string, FolderChat>;

const FOLDER_CHATS_KEY = "backup_folder_chats";
const BOT_CHATS_KEY = "backup_bot_chats";
const FOLDER_ENABLED_KEY = "backup_folder_enabled";

// Saved on/off choice for each folder. A folder with no saved value is on.
function loadFolderEnabled(): Record<string, boolean> {
  try {
    const raw = localStorage.getItem(FOLDER_ENABLED_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(parsed as any)) {
      if (typeof v === "boolean") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function saveFolderEnabled(map: Record<string, boolean>): void {
  try {
    localStorage.setItem(FOLDER_ENABLED_KEY, JSON.stringify(map));
  } catch {
    /* ignore */
  }
}

function loadFolderChats(): FolderChatMap {
  try {
    const raw = localStorage.getItem(FOLDER_CHATS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: FolderChatMap = {};
    for (const [k, v] of Object.entries(parsed as any)) {
      if (v && typeof (v as any).id === "string" && (v as any).id) {
        out[k] = { id: String((v as any).id), title: String((v as any).title || (v as any).id) };
      }
    }
    return out;
  } catch {
    return {};
  }
}

function saveFolderChats(map: FolderChatMap): void {
  try {
    localStorage.setItem(FOLDER_CHATS_KEY, JSON.stringify(map));
  } catch {
    /* ignore */
  }
}

function loadBotChats(): FolderChat[] {
  try {
    const raw = localStorage.getItem(BOT_CHATS_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((c: any) => c && typeof c.id === "string" && c.id)
      .map((c: any) => ({ id: String(c.id), title: String(c.title || c.id) }));
  } catch {
    return [];
  }
}

function saveBotChats(list: FolderChat[]): void {
  try {
    localStorage.setItem(BOT_CHATS_KEY, JSON.stringify(list));
  } catch {
    /* ignore */
  }
}

function fsFolderKey(handle: any): string {
  return `fs:${String(handle?.name || "")}`;
}

function androidFolderKey(id: string): string {
  return `android:${id}`;
}

function notifyAndroidBackupIdle(): void {
  try {
    const b = getAndroidBridge();
    if (b && typeof b.notifyBackupIdle === "function") b.notifyBackupIdle();
  } catch {
    /* ignore */
  }
}

function getAndroidBridge(): any | null {
  if (typeof window === "undefined") return null;
  const b = (window as any).AndroidGallery;
  if (b && typeof b.listBackupFolders === "function" && typeof b.listBackupFolderFiles === "function") return b;
  return null;
}

async function openFolderDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open("backup-folder", 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains("handle")) req.result.createObjectStore("handle");
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function saveFolderHandles(handles: any[]): Promise<void> {
  const db = await openFolderDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction("handle", "readwrite");
    tx.objectStore("handle").put(handles, "dirs");
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function loadFolderHandles(): Promise<any[]> {
  const db = await openFolderDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("handle", "readonly");
    const req = tx.objectStore("handle").get("dirs");
    req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
    req.onerror = () => reject(req.error);
  });
}

async function clearFolderHandles(): Promise<void> {
  const db = await openFolderDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction("handle", "readwrite");
    tx.objectStore("handle").delete("dirs");
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function collectFiles(dirHandle: any): Promise<FileEntry[]> {
  const out: FileEntry[] = [];
  async function walk(dir: any) {
    for await (const [name, handle] of dir.entries()) {
      if (handle.kind === "file") {
        const file = await handle.getFile();
        out.push({ file, parent: dir, name });
      } else if (handle.kind === "directory") {
        await walk(handle);
      }
    }
  }
  await walk(dirHandle);
  return out;
}

function fileSignature(file: File): string {
  return `${file.name}|${file.size}|${file.lastModified}`;
}

function loadSent(): Set<string> {
  try {
    const raw = localStorage.getItem("backup_sent");
    if (!raw) return new Set();
    const arr = JSON.parse(raw);
    return new Set(Array.isArray(arr) ? arr : []);
  } catch {
    return new Set();
  }
}

function saveSent(set: Set<string>): void {
  try {
    localStorage.setItem("backup_sent", JSON.stringify(Array.from(set)));
  } catch {
    /* ignore */
  }
}

export default function Backup({ onSiteLogout }: { onSiteLogout: () => Promise<void> | void }) {
  const [mode, setMode] = useState<BackupMode>(() => {
    if (typeof window === "undefined") return "bot";
    const saved = localStorage.getItem("backup_mode");
    return saved === "account" ? "account" : "bot";
  });

  useEffect(() => {
    try {
      localStorage.setItem("backup_mode", mode);
    } catch {
      /* ignore */
    }
  }, [mode]);

  const [backupAction, setBackupAction] = useState<BackupAction>(() => {
    if (typeof window === "undefined") return "delete";
    try {
      return localStorage.getItem("backup_action") === "keep" ? "keep" : "delete";
    } catch {
      return "delete";
    }
  });

  useEffect(() => {
    try {
      localStorage.setItem("backup_action", backupAction);
    } catch {
      /* ignore */
    }
  }, [backupAction]);

  const [uploadMode, setUploadMode] = useState<"resumable" | "fast">(() => {
    if (typeof window === "undefined") return "resumable";
    try {
      return localStorage.getItem("backup_upload_mode") === "fast" ? "fast" : "resumable";
    } catch {
      return "resumable";
    }
  });

  useEffect(() => {
    try {
      localStorage.setItem("backup_upload_mode", uploadMode);
    } catch {
      /* ignore */
    }
  }, [uploadMode]);

  // Bot state
  const [botStatus, setBotStatus] = useState<BotStatus | null>(null);
  const [botLoading, setBotLoading] = useState(true);
  const [tokenInput, setTokenInput] = useState("");
  const [connecting, setConnecting] = useState(false);
  const [botError, setBotError] = useState<string | null>(null);
  const [chatIdInput, setChatIdInput] = useState(() => (typeof window !== "undefined" ? localStorage.getItem("backup_bot_chat_id") || "" : ""));
  const [savingChat, setSavingChat] = useState(false);
  const [savedBotChat, setSavedBotChat] = useState<{ id: string; title: string } | null>(() => {
    if (typeof window === "undefined") return null;
    const id = localStorage.getItem("backup_bot_chat_id");
    const title = localStorage.getItem("backup_bot_chat_title");
    return id ? { id, title: title || id } : null;
  });
  const [botChats, setBotChats] = useState<FolderChat[]>(() => {
    const list = loadBotChats();
    if (typeof window === "undefined") return list;
    const id = localStorage.getItem("backup_bot_chat_id");
    const title = localStorage.getItem("backup_bot_chat_title");
    if (id && !list.some((c) => c.id === id)) return [{ id, title: title || id }, ...list];
    return list;
  });
  const [folderChats, setFolderChats] = useState<FolderChatMap>(() => loadFolderChats());
  const [folderEnabled, setFolderEnabled] = useState<Record<string, boolean>>(() => loadFolderEnabled());

  // Account state
  const [accountStatus, setAccountStatus] = useState<StatusResponse | null>(null);
  const [accountLoading, setAccountLoading] = useState(true);
  const [activeAccountId, setActiveAccountId] = useState<string | null>(() => (typeof window !== "undefined" ? localStorage.getItem("backup_account_id") : null));
  const [backupChatId, setBackupChatId] = useState<string | null>(() => (typeof window !== "undefined" ? localStorage.getItem("backup_chat_id") : null));
  const [backupChatTitle, setBackupChatTitle] = useState<string | null>(() => (typeof window !== "undefined" ? localStorage.getItem("backup_chat_title") : null));
  const [chats, setChats] = useState<ChatInfo[]>([]);
  const [chatFilter, setChatFilter] = useState("");
  const [loadingChats, setLoadingChats] = useState(false);

  // Common folder state
  const [folderHandles, setFolderHandles] = useState<any[]>([]);
  const [permissions, setPermissions] = useState<string[]>([]);
  const [pickedFiles, setPickedFiles] = useState<File[]>([]);
  const supportsFsAccess = typeof window !== "undefined" && "showDirectoryPicker" in window;
  // The phone app (Android WebView) has no folder picker API. It uses the app bridge instead.
  const useAndroidFolders = !!getAndroidBridge();
  const [androidFolders, setAndroidFolders] = useState<AndroidFolder[]>([]);
  const [androidFoldersLoaded, setAndroidFoldersLoaded] = useState(false);
  const [scheduleDebug, setScheduleDebug] = useState<{
    enabled?: boolean;
    time?: string;
    nextText?: string;
    mode?: string;
    exactAllowed?: boolean;
    lastFiredText?: string;
    lastStatus?: string;
  } | null>(null);

  const [progress, setProgress] = useState<{ done: number; total: number; current: string } | null>(null);
  const progressRef = useRef<{ done: number; total: number; current: string } | null>(null);
  progressRef.current = progress;
  function setRunProgress(next: { done: number; total: number; current: string } | null): void {
    progressRef.current = next;
    setProgress(next);
  }
  // Progress of the one file that is being sent now: bytes sent and total bytes.
  const [fileProgress, setFileProgress] = useState<{ name: string; loaded: number; total: number } | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [unfinishedResumes, setUnfinishedResumes] = useState<{ key: string; record: backupResume.ResumeRecord }[]>([]);
  const [webNotifPerm, setWebNotifPerm] = useState<string>(() => backupNotify.getWebNotifyPermission());
  const [notifTestMsg, setNotifTestMsg] = useState<string | null>(null);
  const [keepAliveEnabled, setKeepAliveEnabled] = useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    try {
      return localStorage.getItem("backup_keep_alive") === "1";
    } catch {
      return false;
    }
  });
  useEffect(() => {
    try {
      if (keepAliveEnabled) localStorage.setItem("backup_keep_alive", "1");
      else localStorage.removeItem("backup_keep_alive");
    } catch {
      /* ignore */
    }
  }, [keepAliveEnabled]);
  useEffect(() => {
    if (getAndroidBridge() || !backupNotify.isWebNotifySupported()) return;
    const syncPerm = () => setWebNotifPerm(backupNotify.getWebNotifyPermission());
    document.addEventListener("visibilitychange", syncPerm);
    window.addEventListener("focus", syncPerm);
    return () => {
      document.removeEventListener("visibilitychange", syncPerm);
      window.removeEventListener("focus", syncPerm);
    };
  }, []);
  // Aborts only the file that is being sent now.
  const cancelRef = useRef<AbortController | null>(null);
  const progressEmitRef = useRef(0);
  const androidNotifEmitRef = useRef(0);
  function emitFileProgress(name: string, loaded: number, total: number, force = false): void {
    const now = Date.now();
    if (!force && now - progressEmitRef.current < 120) return;
    progressEmitRef.current = now;
    setFileProgress({ name, loaded, total });
    const ab = getAndroidBridge();
    const p = progressRef.current;
    if (!ab) {
      backupNotify.showBackupProgressNotification(p?.done || 0, p?.total || 1, name, loaded, total, force);
      if (keepAliveEnabled) {
        bgKeepAlive.updateKeepAliveProgress(p?.done || 0, p?.total || 1, name, loaded, total);
      }
    } else if (
      (typeof ab.showBackupProgressPct === "function" || typeof ab.showBackupProgress === "function") &&
      (force || now - androidNotifEmitRef.current >= 350)
    ) {
      androidNotifEmitRef.current = now;
      const doneFiles = p?.done || 0;
      const totalFiles = Math.max(1, p?.total || 1);
      const safeLoaded = Math.max(0, Math.min(loaded, total || loaded));
      const pct = total > 0 ? Math.round((safeLoaded / total) * 100) : 0;
      const sizeText = total > 0 ? `${mbText(safeLoaded)} / ${mbText(total)} MB` : `${mbText(safeLoaded)} MB`;
      const detail = `${name} · ${sizeText}`;
      try {
        if (typeof ab.showBackupProgressPct === "function") {
          ab.showBackupProgressPct(doneFiles, totalFiles, pct, detail);
        } else {
          ab.showBackupProgress(pct, 100, detail);
        }
      } catch {
        /* ignore */
      }
    }
  }
  const [results, setResults] = useState<UploadResult[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    if (getAndroidBridge()) return;
    if (busy && keepAliveEnabled) {
      bgKeepAlive.startBackgroundKeepAlive("Backing up to Telegram");
    } else if (!busy) {
      bgKeepAlive.stopBackgroundKeepAlive();
    }
  }, [busy, keepAliveEnabled]);

  useEffect(() => () => bgKeepAlive.stopBackgroundKeepAlive(), []);

  const refreshResumes = useCallback(() => {
    setUnfinishedResumes(backupResume.listResumes());
  }, []);

  useEffect(() => {
    let active = true;
    backupResume.hydrateResumes().finally(() => {
      if (active) setUnfinishedResumes(backupResume.listResumes());
    });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!busy) refreshResumes();
  }, [busy, refreshResumes]);

  // While a backup runs, warn before the tab closes, show progress in the tab
  // title, and keep the screen awake.
  useEffect(() => {
    if (!busy) {
      document.title = "Backup to Telegram";
      return;
    }
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [busy]);

  useEffect(() => {
    if (!busy) return;
    if (fileProgress) {
      const total = Math.max(1, fileProgress.total);
      const pct = Math.round((Math.min(fileProgress.loaded, total) / total) * 100);
      document.title = `${pct}% \u2013 ${fileProgress.name} \u2013 Backup`;
    } else if (progress) {
      document.title = `Backup ${Math.min(progress.total, progress.done)}/${progress.total} \u2013 Backup`;
    }
  }, [busy, fileProgress, progress]);

  // Keep the screen awake (re-acquiring after tab switches) and hold a Web Lock
  // while uploads are running so mobile Chrome avoids discarding the tab.
  useEffect(() => {
    if (!busy) return;
    let sentinel: any = null;
    let cancelled = false;
    let releaseLock: (() => void) | null = null;
    const nav = navigator as any;

    const requestWake = () => {
      if (cancelled || document.visibilityState !== "visible") return;
      if (!nav?.wakeLock || typeof nav.wakeLock.request !== "function") return;
      nav.wakeLock
        .request("screen")
        .then((s: any) => {
          if (cancelled) {
            try { s.release(); } catch { /* ignore */ }
          } else {
            sentinel = s;
          }
        })
        .catch(() => { /* wake lock unavailable */ });
    };

    requestWake();
    document.addEventListener("visibilitychange", requestWake);

    if (nav?.locks && typeof nav.locks.request === "function") {
      try {
        void nav.locks.request("cg-backup-running", () => new Promise<void>((resolve) => {
          if (cancelled) { resolve(); return; }
          releaseLock = resolve;
        })).catch(() => { /* Web Locks unavailable */ });
      } catch {
        /* ignore */
      }
    }

    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", requestWake);
      try { sentinel?.release(); } catch { /* ignore */ }
      try { releaseLock?.(); } catch { /* ignore */ }
    };
  }, [busy]);

  const [autoEnabled, setAutoEnabled] = useState(() => {
    if (typeof window === "undefined") return false;
    try {
      const saved = localStorage.getItem("backup_auto");
      if (!saved) return false;
      const parsed = JSON.parse(saved);
      return Boolean(parsed && parsed.enabled);
    } catch {
      return false;
    }
  });
  const [autoTime, setAutoTime] = useState(() => {
    if (typeof window === "undefined") return "01:00";
    try {
      const saved = localStorage.getItem("backup_auto");
      if (!saved) return "01:00";
      const parsed = JSON.parse(saved);
      return parsed && typeof parsed.time === "string" && parsed.time ? parsed.time : "01:00";
    } catch {
      return "01:00";
    }
  });
  const [lastAutoRun, setLastAutoRun] = useState(() => {
    if (typeof window === "undefined") return "";
    try {
      return localStorage.getItem("backup_last_run") || "";
    } catch {
      return "";
    }
  });
  const [notifPermission, setNotifPermission] = useState("");
  const [exactAlarmAllowed, setExactAlarmAllowed] = useState<boolean | null>(null);
  const cancelRunRef = useRef(false);
  // Set when the page is opened from the daily backup reminder notification or scheduled foreground service.
  // The app opens ?view=backup&autostart=1 for automatic scheduled runs.
  const [autoStartPending, setAutoStartPending] = useState(() => {
    if (typeof window === "undefined") return false;
    try {
      const params = new URLSearchParams(window.location.search);
      if (params.get("autostart") === "1") return true;
      return params.get("view") === "backup" && !!getAndroidBridge();
    } catch {
      return false;
    }
  });
  const autoStartRanRef = useRef(false);

  // Target chat helpers. A folder with its own chat sends there. Other folders use the top chat.
  const botConnected = !!botStatus?.connected;
  const botChat = botStatus?.chat || savedBotChat;
  const accountConnected = !!accountStatus?.connected;
  const fallbackChat: FolderChat | null =
    mode === "bot"
      ? botChat
        ? { id: botChat.id, title: botChat.title }
        : null
      : backupChatId
        ? { id: backupChatId, title: backupChatTitle || backupChatId }
        : null;

  function chatForFolder(key: string): FolderChat | null {
    return folderChats[key] || fallbackChat;
  }

  function setFolderChat(key: string, chat: FolderChat | null): void {
    const next: FolderChatMap = { ...folderChats };
    if (chat && chat.id) next[key] = chat;
    else delete next[key];
    saveFolderChats(next);
    setFolderChats(next);
  }

  function isFolderEnabled(key: string): boolean {
    return folderEnabled[key] !== false;
  }

  function setFolderEnabledKey(key: string, on: boolean): void {
    const next: Record<string, boolean> = { ...folderEnabled, [key]: on };
    saveFolderEnabled(next);
    setFolderEnabled(next);
  }

  function clearFolderChatKeys(prefix: string, onlyKey?: string): void {
    const next: FolderChatMap = { ...folderChats };
    let changed = false;
    for (const k of Object.keys(next)) {
      if (onlyKey !== undefined ? k === onlyKey : k.startsWith(prefix)) {
        delete next[k];
        changed = true;
      }
    }
    if (!changed) return;
    saveFolderChats(next);
    setFolderChats(next);
  }

  function rememberBotChat(chat: FolderChat, list: FolderChat[] = botChats): FolderChat[] {
    const next = [chat, ...list.filter((c) => c.id !== chat.id)];
    saveBotChats(next);
    setBotChats(next);
    return next;
  }

  async function addBotChatForFolder(key: string, rawId: string): Promise<void> {
    const chatId = rawId.trim();
    if (!chatId) return;
    setError(null);
    try {
      const saved = localBot.loadBackupBot();
      if (!saved) {
        setError("Connect a bot first.");
        return;
      }
      const c = await localBot.getChatInfo(saved.token, chatId);
      const chat = { id: c.id, title: c.title };
      rememberBotChat(chat);
      setFolderChat(key, chat);
      setMessage(`Folder will send to ${chat.title}.`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not read that chat.");
    }
  }

  // Only folders with a tick are used for this backup run.
  const enabledAndroidFolders = androidFolders.filter((f) => isFolderEnabled(androidFolderKey(f.id)));
  const enabledFsFolders = folderHandles
    .map((handle, index) => ({ handle, index }))
    .filter(({ handle }) => isFolderEnabled(fsFolderKey(handle)));
  const hasGrantedFolder = enabledFsFolders.some(({ index }) => permissions[index] === "granted");
  const hasAnyFolder = useAndroidFolders ? enabledAndroidFolders.length > 0 : enabledFsFolders.length > 0;
  const hasGrantedAny = useAndroidFolders
    ? enabledAndroidFolders.some((f) => f.hasRead !== false)
    : hasGrantedFolder;
  const missingFolderChat = useAndroidFolders
    ? enabledAndroidFolders.some((f) => !chatForFolder(androidFolderKey(f.id)))
    : enabledFsFolders.some(({ handle }) => !chatForFolder(fsFolderKey(handle)));
  const foldersUseChats = useAndroidFolders || supportsFsAccess;
  const autoReady = (mode === "bot" ? botConnected : accountConnected) && !missingFolderChat;

  // Load bot status from this browser (the backup bot never goes to the server).
  async function fetchBotStatus(silent = false) {
    if (!silent) setBotLoading(true);
    try {
      const saved = localBot.loadBackupBot();
      if (!saved) {
        setBotStatus({ connected: false, user: null, chat: null, stale: false });
        return;
      }
      let user = saved.user;
      const chat = saved.chat;
      try {
        user = await localBot.verifyBackupBot(saved.token);
        localBot.saveBackupBot({ token: saved.token, user, chat });
      } catch (e) {
        const msg = e instanceof Error ? e.message : "";
        if (/not accept this bot token|not valid|unauthorized/i.test(msg)) {
          localBot.saveBackupBot(null);
          setBotStatus({ connected: false, user: null, chat: null, stale: true });
          return;
        }
      }
      const next: BotStatus = { connected: true, user, chat, stale: false };
      setBotStatus(next);
      if (chat) {
        setSavedBotChat(chat);
        try {
          localStorage.setItem("backup_bot_chat_id", chat.id);
          localStorage.setItem("backup_bot_chat_title", chat.title);
        } catch {
          /* ignore */
        }
        setBotChats((prev) => {
          if (prev.some((c) => c.id === chat.id)) return prev;
          const next = [{ id: chat.id, title: chat.title }, ...prev];
          saveBotChats(next);
          return next;
        });
      }
    } catch {
      setBotStatus({ connected: false, user: null, chat: null, stale: false });
    } finally {
      setBotLoading(false);
    }
  }

  useEffect(() => {
    void fetchBotStatus();
  }, []);

  // Load account status
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const data = await backend.getStatus();
        if (!cancelled) setAccountStatus(data);
      } catch {
        if (!cancelled) setAccountStatus(null);
      } finally {
        if (!cancelled) setAccountLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem("backup_auto", JSON.stringify({ enabled: autoEnabled, time: autoTime }));
    } catch {
      /* ignore */
    }
  }, [autoEnabled, autoTime]);

  const refreshScheduleDebug = useCallback(() => {
    const b = getAndroidBridge();
    if (!b || typeof b.getScheduleDebugInfo !== "function") {
      setScheduleDebug(null);
      return;
    }
    try {
      const parsed = JSON.parse(b.getScheduleDebugInfo() || "{}");
      if (parsed && typeof parsed === "object") setScheduleDebug(parsed);
    } catch {
      setScheduleDebug(null);
    }
  }, []);

  // Keep the Android alarm in sync with the auto-backup toggle.
  useEffect(() => {
    const b = getAndroidBridge();
    if (!b || typeof b.setAutoBackupEnabled !== "function") return;
    try {
      // Set the time first, then enable. Enabling reschedules the alarm with the saved time.
      if (typeof b.setAutoBackupTime === "function") b.setAutoBackupTime(autoTime);
      b.setAutoBackupEnabled(autoEnabled);
    } catch {
      /* ignore */
    }
    refreshScheduleDebug();
  }, [autoEnabled, autoTime, refreshScheduleDebug]);

  const refreshNotifPermission = useCallback(() => {
    const b = getAndroidBridge();
    if (!b || typeof b.getNotificationPermission !== "function") {
      setNotifPermission("");
      setExactAlarmAllowed(null);
      return;
    }
    try {
      setNotifPermission(String(b.getNotificationPermission()));
    } catch {
      setNotifPermission("");
    }
    try {
      if (typeof b.canScheduleExactAlarms === "function") {
        setExactAlarmAllowed(Boolean(b.canScheduleExactAlarms()));
      } else {
        setExactAlarmAllowed(null);
      }
    } catch {
      setExactAlarmAllowed(null);
    }
    refreshScheduleDebug();
  }, [refreshScheduleDebug]);

  useEffect(() => {
    if (!useAndroidFolders) return;
    refreshNotifPermission();
    const onVisible = () => {
      if (document.visibilityState === "visible") refreshNotifPermission();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", refreshNotifPermission);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", refreshNotifPermission);
    };
  }, [useAndroidFolders, refreshNotifPermission]);

  const refreshAndroidFolders = useCallback(() => {
    const b = getAndroidBridge();
    if (!b) {
      setAndroidFoldersLoaded(true);
      return;
    }
    try {
      const arr = JSON.parse(b.listBackupFolders() || "[]");
      setAndroidFolders(
        Array.isArray(arr)
          ? arr
              .filter((f: any) => f && typeof f.id === "string")
              .map((f: any) => ({
                id: f.id,
                name: String(f.name || "Folder"),
                hasRead: typeof f.hasRead === "boolean" ? f.hasRead : undefined,
                hasWrite: typeof f.hasWrite === "boolean" ? f.hasWrite : undefined,
              }))
          : [],
      );
    } catch {
      setAndroidFolders([]);
    } finally {
      setAndroidFoldersLoaded(true);
    }
  }, []);

  useEffect(() => {
    if (!useAndroidFolders) return;
    refreshAndroidFolders();
    (window as any).__cgFolderPicked = (json: string) => {
      if (json) {
        setMessage("Folder added.");
        setError(null);
      }
      refreshAndroidFolders();
    };
    (window as any).__cgCancelBackup = () => {
      cancelRunRef.current = true;
      setCancelling(true);
      try {
        cancelRef.current?.abort();
      } catch {
        /* ignore */
      }
    };
    return () => {
      try {
        delete (window as any).__cgFolderPicked;
        delete (window as any).__cgCancelBackup;
      } catch {
        (window as any).__cgFolderPicked = null;
        (window as any).__cgCancelBackup = null;
      }
    };
  }, [useAndroidFolders, refreshAndroidFolders]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const h = await loadFolderHandles();
        if (!cancelled) setFolderHandles(h);
      } catch {
        /* ignore */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const permMode: "read" | "readwrite" = backupAction === "delete" ? "readwrite" : "read";
  const [autoNeedsPerm, setAutoNeedsPerm] = useState(false);

  const refreshFsPermissions = useCallback(async (handles: any[] = folderHandles, modeToCheck: "read" | "readwrite" = permMode) => {
    const perms = await Promise.all(
      handles.map(async (h) => {
        try {
          const p = await h.queryPermission({ mode: modeToCheck });
          return p || "prompt";
        } catch {
          return "prompt";
        }
      }),
    );
    setPermissions(perms);
    return perms;
  }, [folderHandles, permMode]);

  useEffect(() => {
    if (!folderHandles.length) {
      setPermissions([]);
      return;
    }
    void refreshFsPermissions(folderHandles, permMode);
    const onFocus = () => {
      if (document.visibilityState === "visible") void refreshFsPermissions(folderHandles, permMode);
    };
    document.addEventListener("visibilitychange", onFocus);
    window.addEventListener("focus", onFocus);
    return () => {
      document.removeEventListener("visibilitychange", onFocus);
      window.removeEventListener("focus", onFocus);
    };
  }, [folderHandles, permMode, refreshFsPermissions]);

  // Default active account
  useEffect(() => {
    if (!accountStatus?.accounts?.length) return;
    const accounts = (accountStatus.accounts || []).filter((a) => !String(a?.id || "").startsWith("bot:"));
    if (!accounts.length) return;
    if (activeAccountId && accounts.some((a) => a.id === activeAccountId)) return;
    const first = accounts[0].id;
    setActiveAccountId(first);
    try { localStorage.setItem("backup_account_id", first); } catch { /* ignore */ }
  }, [accountStatus?.accounts, activeAccountId]);

  // Account chats
  useEffect(() => {
    if (!accountStatus?.connected) return;
    if (!activeAccountId) return;
    let cancelled = false;
    setLoadingChats(true);
    backend
      .listChats()
      .then((list) => {
        if (cancelled) return;
        const sorted = [...list]
          .filter((c) => c.accountId === activeAccountId)
          .sort((a, b) => (a.title === "Saved Messages" ? -1 : b.title === "Saved Messages" ? 1 : a.title.localeCompare(b.title)));
        setChats(sorted);
        if (backupChatId && !sorted.some((c) => c.id === backupChatId)) {
          setBackupChatId(null);
          setBackupChatTitle(null);
          localStorage.removeItem("backup_chat_id");
          localStorage.removeItem("backup_chat_title");
        }
        setFolderChats((prev) => {
          const next: FolderChatMap = {};
          let changed = false;
          for (const [k, v] of Object.entries(prev)) {
            if (sorted.some((c) => c.id === v.id)) next[k] = v;
            else changed = true;
          }
          if (!changed) return prev;
          saveFolderChats(next);
          return next;
        });
      })
      .catch(() => {
        /* ignore */
      })
      .finally(() => {
        if (!cancelled) setLoadingChats(false);
      });
    return () => {
      cancelled = true;
    };
  }, [accountStatus?.connected, activeAccountId]);

  // Default account backup chat to Saved Messages
  useEffect(() => {
    if (mode !== "account") return;
    if (backupChatId) return;
    const selfChat = chats.find((c) => c.title === "Saved Messages");
    if (!selfChat) return;
    setBackupChatId(selfChat.id);
    setBackupChatTitle(selfChat.title);
    try {
      localStorage.setItem("backup_chat_id", selfChat.id);
      localStorage.setItem("backup_chat_title", selfChat.title);
    } catch {
      /* ignore */
    }
  }, [mode, chats, backupChatId]);

  // Bot handlers
  async function connectBot() {
    setError(null);
    setBotError(null);
    setMessage(null);
    const token = tokenInput.trim();
    if (!token) {
      setBotError("Enter the bot token from @BotFather.");
      return;
    }
    setConnecting(true);
    try {
      const clean = localBot.normalizeToken(token);
      if (!localBot.isTokenFormat(clean)) {
        setBotError("Enter the bot token from @BotFather. It looks like 123456789:AA… (numbers, a colon, then letters).");
        return;
      }
      const user = await localBot.verifyBackupBot(clean);
      localBot.saveBackupBot({ token: clean, user, chat: null });
      setTokenInput("");
      await fetchBotStatus(true);
      setMessage("Bot connected in this browser.");
    } catch (e) {
      setBotError(e instanceof Error ? e.message : "Could not connect the bot.");
    } finally {
      setConnecting(false);
    }
  }

  async function disconnectBot() {
    setError(null);
    setMessage(null);
    try {
      localBot.saveBackupBot(null);
      await fetchBotStatus(true);
      setMessage("Bot disconnected.");
    } catch {
      setError("Could not disconnect.");
    }
  }

  async function saveChat() {
    setError(null);
    setMessage(null);
    const chatId = chatIdInput.trim();
    if (!chatId) {
      setError("Enter a chat ID.");
      return;
    }
    setSavingChat(true);
    try {
      const saved = localBot.loadBackupBot();
      if (!saved) {
        setError("Connect a bot first.");
        return;
      }
      const c = await localBot.getChatInfo(saved.token, chatId);
      localBot.saveBackupBot({ ...saved, chat: c });
      setBotStatus((prev) => (prev ? { ...prev, chat: c } : { connected: true, user: saved.user, chat: c, stale: false }));
      setSavedBotChat(c);
      try {
        localStorage.setItem("backup_bot_chat_id", c.id);
        localStorage.setItem("backup_bot_chat_title", c.title);
      } catch {
        /* ignore */
      }
      rememberBotChat({ id: c.id, title: c.title });
      setMessage("Backup chat saved.");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Cannot reach Telegram.");
    } finally {
      setSavingChat(false);
    }
  }

  // Account handlers
  function chooseAccountChat(chat: ChatInfo) {
    setBackupChatId(chat.id);
    setBackupChatTitle(chat.title);
    localStorage.setItem("backup_chat_id", chat.id);
    localStorage.setItem("backup_chat_title", chat.title);
    setMessage("Backup chat selected.");
  }

  function clearAccountChat() {
    setBackupChatId(null);
    setBackupChatTitle(null);
    localStorage.removeItem("backup_chat_id");
    localStorage.removeItem("backup_chat_title");
    setMessage("Backup chat cleared.");
  }

  // Folder handlers
  async function chooseFolder() {
    setError(null);
    setMessage(null);
    if (!("showDirectoryPicker" in window)) {
      setError("This browser does not support folder selection. Use a recent Chrome or Edge.");
      return;
    }
    try {
      const handle = await (window as any).showDirectoryPicker({ mode: permMode });
      const newList = [...folderHandles, handle];
      await saveFolderHandles(newList);
      setFolderHandles(newList);
      setMessage("Folder added.");
    } catch (e) {
      if (e && (e as any).name !== "AbortError") {
        setError(e instanceof Error ? e.message : "Could not select the folder.");
      }
    }
  }

  async function grantFolderPermission(index: number) {
    const handle = folderHandles[index];
    if (!handle) return;
    try {
      const perm = await handle.requestPermission({ mode: permMode });
      setPermissions((prev) => {
        const next = [...prev];
        while (next.length < folderHandles.length) next.push("prompt");
        next[index] = perm || "prompt";
        return next;
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not get permission.");
    }
  }

  async function removeFolder(index: number) {
    const removed = folderHandles[index];
    const newList = folderHandles.filter((_, i) => i !== index);
    await saveFolderHandles(newList);
    setFolderHandles(newList);
    if (removed) clearFolderChatKeys("", fsFolderKey(removed));
    setMessage("Folder removed.");
  }

  async function removeAllFolders() {
    await clearFolderHandles();
    setFolderHandles([]);
    clearFolderChatKeys("fs:");
    setMessage("All folders removed.");
  }

  // Folder handlers for the phone app
  function addAndroidFolder() {
    setError(null);
    setMessage(null);
    const b = getAndroidBridge();
    if (!b) {
      setError("Folder selection is not available in this app.");
      return;
    }
    if (typeof b.pickBackupFolder !== "function") {
      setError("Folder selection is not available in this app.");
      return;
    }
    try {
      b.pickBackupFolder();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not open the folder picker.");
    }
  }

  function removeAndroidFolder(id: string) {
    const b = getAndroidBridge();
    if (!b) return;
    try {
      b.removeBackupFolder(id);
    } catch {
      /* ignore */
    }
    refreshAndroidFolders();
    clearFolderChatKeys("", androidFolderKey(id));
    setMessage("Folder removed.");
  }

  function clearAndroidFolders() {
    const b = getAndroidBridge();
    if (!b) return;
    try {
      b.removeAllBackupFolders();
    } catch {
      /* ignore */
    }
    refreshAndroidFolders();
    clearFolderChatKeys("android:");
    setMessage("All folders removed.");
  }

  async function scanAndroidFolderAsync(b: any, folder: AndroidFolder): Promise<AndroidFile[]> {
    if (typeof b.startFolderScan === "function" && typeof b.pollFolderScan === "function") {
      const scanId = b.startFolderScan(folder.id);
      if (typeof scanId === "string" && scanId.indexOf("ERR:") !== 0) {
        try {
          for (;;) {
            if (cancelRunRef.current) {
              if (typeof b.cancelFolderScan === "function") b.cancelFolderScan(scanId);
              return [];
            }
            const raw = b.pollFolderScan(scanId);
            const parsed = JSON.parse(raw || "{}");
            if (parsed.done) {
              return Array.isArray(parsed.files) ? parsed.files : [];
            }
            setMessage(`Scanning ${folder.name}… ${parsed.count || 0} file(s) found`);
            await new Promise((r) => setTimeout(r, 150));
          }
        } catch {
          return [];
        }
      }
    }
    // Fallback for older APKs without async folder scan.
    await new Promise((r) => setTimeout(r, 0));
    try {
      const parsed = JSON.parse(b.listBackupFolderFiles(folder.id) || "[]");
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  async function readAndroidFile(
    b: any,
    folderId: string,
    entry: AndroidFile,
    signal?: AbortSignal,
    onReadProgress?: (loaded: number, total: number) => void,
  ): Promise<File> {
    const started = b.beginBackupRead(folderId, entry.docId);
    if (typeof started !== "string" || started.indexOf("ERR:") === 0) {
      throw new Error(typeof started === "string" && started.indexOf("ERR:") === 0 ? started.slice(4) : "Could not open the file.");
    }
    const readId = started;
    const parts: BlobPart[] = [];
    const expectedTotal = Math.max(0, Number(entry.size) || 0);
    let bytesRead = 0;
    let lastYield = Date.now();
    try {
      for (;;) {
        if (signal?.aborted || cancelRunRef.current) {
          throw new Error("Cancelled.");
        }
        const b64 = b.readBackupChunk(readId, 256 * 1024);
        if (typeof b64 !== "string") throw new Error("Could not read the file.");
        if (b64.indexOf("ERR:") === 0) throw new Error(b64.slice(4));
        if (!b64) break;
        const bin = atob(b64);
        const len = bin.length;
        const u8 = new Uint8Array(len);
        for (let i = 0; i < len; i += 1) u8[i] = bin.charCodeAt(i);
        parts.push(u8);
        bytesRead += len;
        if (onReadProgress) onReadProgress(bytesRead, expectedTotal || bytesRead);
        // Yield after every chunk so the WebView UI, spinner, progress bar, and Cancel button stay responsive.
        const now = Date.now();
        if (now - lastYield >= 8 || len >= 128 * 1024) {
          lastYield = now;
          await new Promise((r) => setTimeout(r, 0));
        }
      }
    } finally {
      try {
        b.endBackupRead(readId);
      } catch {
        /* ignore */
      }
    }
    return new File(parts, entry.name || "file", { type: entry.mime || "" });
  }

  function decodeBase64ToU8(b64: string): Uint8Array {
    const bin = atob(b64);
    const len = bin.length;
    const u8 = new Uint8Array(len);
    for (let i = 0; i < len; i += 1) u8[i] = bin.charCodeAt(i);
    return u8;
  }

  function openAndroidLazyReader(
    b: any,
    folderId: string,
    entry: AndroidFile,
  ): { size: number; readSlice: (offset: number, length: number) => Promise<Uint8Array>; close: () => void } | null {
    if (
      typeof b.beginBackupRange !== "function" ||
      typeof b.readBackupRangeAt !== "function" ||
      typeof b.endBackupRange !== "function"
    ) {
      return null;
    }
    const raw = b.beginBackupRange(folderId, entry.docId);
    if (typeof raw !== "string" || raw.indexOf("ERR:") === 0) return null;
    let parsed: { id?: string; size?: number };
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
    if (!parsed || typeof parsed.id !== "string" || !parsed.id) return null;
    const rangeId = parsed.id;
    const size = typeof parsed.size === "number" && parsed.size >= 0 ? parsed.size : Number(entry.size) || 0;
    let closed = false;
    const readSlice = async (offset: number, length: number): Promise<Uint8Array> => {
      if (closed) throw new Error("File handle closed.");
      const maxChunk = 512 * 1024;
      const clampedLen = Math.max(0, length);
      if (clampedLen === 0) return new Uint8Array(0);
      if (clampedLen <= maxChunk) {
        const b64 = b.readBackupRangeAt(rangeId, offset, clampedLen);
        if (typeof b64 !== "string") throw new Error("Could not read the file.");
        if (b64.indexOf("ERR:") === 0) throw new Error(b64.slice(4));
        if (!b64) return new Uint8Array(0);
        return decodeBase64ToU8(b64);
      }
      const chunks: Uint8Array[] = [];
      let totalRead = 0;
      let lastYield = Date.now();
      for (let off = 0; off < clampedLen; off += maxChunk) {
        const want = Math.min(maxChunk, clampedLen - off);
        const b64 = b.readBackupRangeAt(rangeId, offset + off, want);
        if (typeof b64 !== "string") throw new Error("Could not read the file.");
        if (b64.indexOf("ERR:") === 0) throw new Error(b64.slice(4));
        if (!b64) break;
        const u8 = decodeBase64ToU8(b64);
        chunks.push(u8);
        totalRead += u8.byteLength;
        if (u8.byteLength < want) break;
        if (Date.now() - lastYield >= 16) {
          lastYield = Date.now();
          await new Promise((r) => setTimeout(r, 0));
        }
      }
      const out = new Uint8Array(totalRead);
      let pos = 0;
      for (const c of chunks) {
        out.set(c, pos);
        pos += c.byteLength;
      }
      return out;
    };
    const close = () => {
      if (closed) return;
      closed = true;
      try { b.endBackupRange(rangeId); } catch { /* ignore */ }
    };
    return { size, readSlice, close };
  }

  // Upload. folderKey picks the chat of that folder. No key uses the top chat.
  // onProgress gets (bytes sent, total bytes) of this file, over all its parts.
  async function uploadOne(
    file: File,
    folderKey?: string,
    onProgress?: (loaded: number, total: number) => void,
    signal?: AbortSignal,
    resumeKey?: string,
    readSlice?: (offset: number, length: number) => Promise<Uint8Array>,
    explicitSize?: number,
  ): Promise<{ ok: boolean; error: string }> {
    if (signal?.aborted) return { ok: false, error: "Cancelled." };
    const target = folderKey !== undefined ? chatForFolder(folderKey) : fallbackChat;
    if (!target) return { ok: false, error: "Choose a backup chat first." };
    if (mode === "bot") {
      const saved = localBot.loadBackupBot();
      if (!saved) return { ok: false, error: "Connect a bot first." };
      try {
        return await localBot.sendBackupFile(saved.token, target.id, file, file.name, onProgress, signal, resumeKey, readSlice, explicitSize);
      } catch (e) {
        if (signal?.aborted) return { ok: false, error: "Cancelled." };
        return { ok: false, error: e instanceof Error ? e.message : "Upload failed." };
      }
    }
    // account mode
    try {
      await sendBackupFile(target.id, file, activeAccountId, onProgress, signal, resumeKey, readSlice, explicitSize);
      return { ok: true, error: "" };
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Upload failed.";
      if (signal?.aborted || /^Cancelled\.$/.test(msg)) {
        return { ok: false, error: "Cancelled." };
      }
      if (/can'?t write in this chat/i.test(msg) || /CHAT_WRITE_FORBIDDEN/i.test(msg) || /PEER_ID_INVALID/i.test(msg)) {
        return { ok: false, error: "Cannot write to this chat. Pick a chat you can send to (Saved Messages or a group you can post in)." };
      }
      return { ok: false, error: msg };
    }
  }

  async function runAndroidBackup(auto = false): Promise<boolean> {
    const b = getAndroidBridge();
    if (!b) return true;
    if (!androidFolders.length) {
      if (typeof b.notifyBackupIdle === "function") b.notifyBackupIdle();
      return true;
    }
    if (!enabledAndroidFolders.length) {
      setMessage("No folders selected for backup. Tick at least one folder.");
      if (typeof b.notifyBackupIdle === "function") b.notifyBackupIdle();
      return true;
    }
    if (mode === "bot" && !botConnected) {
      if (typeof b.notifyBackupIdle === "function") b.notifyBackupIdle();
      return true;
    }
    if (mode === "account" && !accountConnected) {
      if (typeof b.notifyBackupIdle === "function") b.notifyBackupIdle();
      return true;
    }

    const isFast = uploadMode === "fast";
    cancelRunRef.current = false;
    setBusy(true);
    setError(null);
    setMessage("Scanning selected folders…");
    setResults([]);
    // Only hydrate resume journal when Resumable tracking is enabled.
    if (!isFast) {
      await backupResume.hydrateResumes();
      refreshResumes();
    }
    // Yield immediately so React paints the spinner and status text before any native work.
    await new Promise((r) => setTimeout(r, 0));
    let finishedWithResult = false;
    try {
      const sent = loadSent();
      const entries: { folderId: string; file: AndroidFile; sig: string; key: string }[] = [];
      let totalFound = 0;
      for (const folder of enabledAndroidFolders) {
        if (cancelRunRef.current) break;
        if (folder.hasRead === false) continue;
        setMessage(`Scanning ${folder.name}…`);
        const list = await scanAndroidFolderAsync(b, folder);
        for (const item of list) {
          if (!item || typeof item.docId !== "string") continue;
          totalFound += 1;
          const sig = `android:${folder.id}:${item.relPath || item.name}|${item.size}|${item.mtime}`;
          if (!sent.has(sig)) entries.push({ folderId: folder.id, file: item, sig, key: androidFolderKey(folder.id) });
        }
      }
      if (cancelRunRef.current) {
        setMessage("Backup cancelled.");
        return false;
      }
      if (!totalFound) {
        setMessage("No files found in the selected folders.");
        if (auto && typeof b.backupCompleted === "function") b.backupCompleted();
        return true;
      }
      if (!entries.length) {
        setMessage("No new files to back up. Everything was already sent.");
        if (auto && typeof b.backupCompleted === "function") b.backupCompleted();
        return true;
      }
      const deleteAfter = deleteAfterBackup();
      const out: UploadResult[] = [];
      let deleted = 0;
      setMessage(`Found ${entries.length} new file(s). Starting backup…`);
      setRunProgress({ done: 0, total: entries.length, current: entries[0].file.name });
      // Promote to a real Android Foreground Service (type=dataSync) ONLY while uploading.
      if (typeof b.startBackupService === "function") {
        b.startBackupService(entries.length, entries[0].file.name);
      } else if (typeof b.showBackupProgress === "function") {
        b.showBackupProgress(0, entries.length, entries[0].file.name);
      }
      await new Promise((r) => setTimeout(r, 0));

      // Resumable mode uses lazy SAF reads above 10 MB (account) / 19 MB (bot) to skip uploaded parts.
      // Fast mode buffers files <= 150 MB into RAM once so uploads run with zero JS-Java bridge overhead.
      const lazyThreshold = isFast
        ? 150 * 1024 * 1024
        : mode === "bot"
          ? 19 * 1024 * 1024
          : 10 * 1024 * 1024;

      for (let i = 0; i < entries.length; i += 1) {
        if (cancelRunRef.current) break;
        const item = entries[i];
        setRunProgress({ done: i, total: entries.length, current: item.file.name });
        const target = chatForFolder(item.key);
        const resumeKey = isFast ? undefined : item.sig;
        const existingRec = !isFast ? backupResume.readResume(item.sig) : null;
        const resumeMatches =
          !isFast &&
          !!existingRec &&
          !!target &&
          backupResume.matchesResume(existingRec, mode, target.id, mode === "account" ? activeAccountId : null);
        const resumedBytes = resumeMatches ? backupResume.computeUploadedBytes(existingRec!) : 0;
        const knownTotal = Math.max(0, Number(item.file.size) || existingRec?.totalSize || 0);
        const resumedPct = resumedBytes > 0 && knownTotal > 0 ? Math.min(99, Math.round((resumedBytes / knownTotal) * 100)) : 0;

        let ok = false;
        let err = "";
        const ctrl = new AbortController();
        cancelRef.current = ctrl;
        setCancelling(false);
        const lazyReader = knownTotal > lazyThreshold ? openAndroidLazyReader(b, item.folderId, item.file) : null;
        try {
          if (lazyReader && lazyReader.size > 0) {
            const stub = new File([], item.file.name || "file", { type: item.file.mime || "" });
            if (resumedBytes > 0) {
              setMessage(`Resuming ${item.file.name} from ${resumedPct}%…`);
              emitFileProgress(item.file.name, Math.min(resumedBytes, lazyReader.size), lazyReader.size, true);
            } else {
              setMessage(`Uploading ${item.file.name}…`);
              emitFileProgress(item.file.name, 0, lazyReader.size, true);
            }
            const res = await uploadOne(
              stub,
              item.key,
              (loaded, total) => emitFileProgress(item.file.name, loaded, total),
              ctrl.signal,
              resumeKey,
              lazyReader.readSlice,
              lazyReader.size,
            );
            ok = res.ok;
            err = res.error;
            if (ok) emitFileProgress(item.file.name, lazyReader.size, lazyReader.size, true);
          } else {
            if (lazyReader) lazyReader.close();
            setMessage(resumedBytes > 0 ? `Resuming ${item.file.name} from ${resumedPct}%…` : `Reading ${item.file.name}…`);
            if (typeof b.showBackupProgressPct === "function") {
              b.showBackupProgressPct(i, entries.length, resumedPct, resumedBytes > 0 ? `Resuming ${item.file.name}` : `Reading ${item.file.name}`);
            } else if (typeof b.showBackupProgress === "function") {
              b.showBackupProgress(resumedPct, 100, resumedBytes > 0 ? `Resuming ${item.file.name}` : `Reading ${item.file.name}`);
            }
            const file = await readAndroidFile(b, item.folderId, item.file, ctrl.signal, (loaded, total) => {
              if (resumedBytes === 0) emitFileProgress(`Reading: ${item.file.name}`, loaded, total);
            });
            if (ctrl.signal.aborted || cancelRunRef.current) {
              ok = false;
              err = "Cancelled.";
            } else {
              setMessage(resumedBytes > 0 ? `Resuming ${item.file.name} from ${resumedPct}%…` : `Uploading ${item.file.name}…`);
              emitFileProgress(item.file.name, Math.min(resumedBytes, file.size), file.size, true);
              const res = await uploadOne(file, item.key, (loaded, total) => emitFileProgress(item.file.name, loaded, total), ctrl.signal, resumeKey);
              ok = res.ok;
              err = res.error;
              if (ok) emitFileProgress(item.file.name, file.size, file.size, true);
            }
          }
        } catch (e) {
          ok = false;
          err = (ctrl.signal.aborted || cancelRunRef.current) ? "Cancelled." : e instanceof Error ? e.message : "Could not read the file.";
        } finally {
          lazyReader?.close();
          if (cancelRef.current === ctrl) cancelRef.current = null;
        }
        if (ok) {
          sent.add(item.sig);
          saveSent(sent);
          if (deleteAfter) {
            try {
              const delErr = b.deleteBackupFile(item.folderId, item.file.docId);
              if (!delErr) deleted += 1;
            } catch {
              /* deletion not supported or already gone */
            }
          }
        }
        out.push({ name: item.file.name, ok, error: ok ? "" : err });
      }

      setRunProgress({ done: out.length, total: entries.length, current: "" });
      setFileProgress(null);
      setResults(out);
      const failed = out.filter((r) => !r.ok).length;
      const wasCancelled = cancelRunRef.current;
      const _b = (typeof window !== "undefined" ? (window as any).AndroidGallery : null);
      if (wasCancelled) {
        if (_b && typeof _b.clearBackupNotification === "function") _b.clearBackupNotification();
        if (_b && typeof _b.notifyBackupIdle === "function") _b.notifyBackupIdle();
        setMessage(`Backup cancelled (${out.length - failed} sent before stopping).`);
        return false;
      }
      if (_b && typeof _b.showBackupResult === "function") {
        const failedNames = out.filter((r) => !r.ok).map((r) => r.name + ": " + r.error).join("; ");
        _b.showBackupResult(out.length - failed, failed, failedNames);
        finishedWithResult = true;
      }
      if (_b && typeof _b.backupCompleted === "function") _b.backupCompleted();
      setMessage(
        failed
          ? `${out.length - failed} of ${out.length} files sent. ${failed} failed. ${deleted} deleted from the device.`
          : deleteAfter
            ? `All ${out.length} files sent. ${deleted} deleted from the device.`
            : `All ${out.length} files sent. Files were kept on this device.`,
      );
      return failed === 0;
    } catch (e) {
      setError(e instanceof Error ? e.message : "Backup failed.");
      return false;
    } finally {
      cancelRunRef.current = false;
      setFileProgress(null);
      setBusy(false);
      if (!finishedWithResult && typeof b.notifyBackupIdle === "function") {
        b.notifyBackupIdle();
      }
    }
  }

  async function runBackupAll(auto = false): Promise<boolean> {
    if (useAndroidFolders) return runAndroidBackup(auto);
    if (!folderHandles.length) return true;
    if (!enabledFsFolders.length) {
      setMessage("No folders selected for backup. Tick at least one folder.");
      return true;
    }
    if (mode === "bot" && !botConnected) return true;
    if (mode === "account" && !accountConnected) return true;

    setBusy(true);
    setError(null);
    setMessage(null);
    setResults([]);
    try {
      // Make sure permission is granted before reading. On a user click we can
      // ask for it here, so the user does not have to grant it separately.
      let effectivePerms: string[];
      if (!auto) {
        const nextPerms = [...permissions];
        while (nextPerms.length < folderHandles.length) nextPerms.push("prompt");
        for (const { handle, index: i } of enabledFsFolders) {
          let perm = "prompt";
          try {
            perm = await handle.queryPermission({ mode: permMode });
          } catch {
            perm = "prompt";
          }
          if (perm !== "granted") {
            try {
              perm = await handle.requestPermission({ mode: permMode });
            } catch {
              perm = "prompt";
            }
          }
          nextPerms[i] = perm || "prompt";
        }
        setPermissions(nextPerms);
        effectivePerms = nextPerms;
        setAutoNeedsPerm(false);
      } else {
        effectivePerms = await Promise.all(
          folderHandles.map(async (h) => {
            try { return (await h.queryPermission({ mode: permMode })) || "prompt"; }
            catch { return "prompt"; }
          }),
        );
        setPermissions(effectivePerms);
      }
      const sent = loadSent();
      const allEntries: Array<FileEntry & { key: string }> = [];
      for (const { handle, index: i } of enabledFsFolders) {
        if ((effectivePerms[i] || "prompt") !== "granted") continue;
        const key = fsFolderKey(handle);
        for (const entry of await collectFiles(handle)) allEntries.push({ ...entry, key });
      }
      const entries = allEntries.filter((e) => !sent.has(fileSignature(e.file)));
      if (!allEntries.length) {
        setMessage("No files found in the selected folders.");
        setBusy(false);
        return true;
      }
      if (!entries.length) {
        setMessage("No new files to back up. Everything was already sent.");
        setBusy(false);
        return true;
      }
      const deleteAfter = deleteAfterBackup();
      const out: UploadResult[] = [];
      setRunProgress({ done: 0, total: entries.length, current: entries[0].file.name });
      if (!getAndroidBridge()) {
        backupNotify.resetProgressNotification();
        backupNotify.showBackupProgressNotification(0, entries.length, entries[0].file.name, 0, entries[0].file.size, true);
        if (keepAliveEnabled) bgKeepAlive.startBackgroundKeepAlive(`Backing up (1/${entries.length})`);
      }

      for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i];
        setRunProgress({ done: i, total: entries.length, current: entry.file.name });
        const ctrl = new AbortController();
        cancelRef.current = ctrl;
        setCancelling(false);
        let res: { ok: boolean; error: string } = { ok: false, error: "Upload failed." };
        try {
          res = await uploadOne(entry.file, entry.key, (loaded, total) => emitFileProgress(entry.file.name, loaded, total), ctrl.signal, uploadMode === "fast" ? undefined : fileSignature(entry.file));
        } catch (e) {
          res = { ok: false, error: ctrl.signal.aborted ? "Cancelled." : e instanceof Error ? e.message : "Upload failed." };
        } finally {
          if (cancelRef.current === ctrl) cancelRef.current = null;
        }
        const { ok, error: err } = res;
        if (ok) emitFileProgress(entry.file.name, entry.file.size, entry.file.size, true);
        if (ok) {
          sent.add(fileSignature(entry.file));
          saveSent(sent);
        }
        if (ok && deleteAfter) {
          try {
            await entry.parent.removeEntry(entry.name);
          } catch {
            /* deletion not supported or already gone */
          }
        }
        out.push({ name: entry.file.name, ok, error: ok ? "" : err });
      }

      setRunProgress({ done: entries.length, total: entries.length, current: "" });
      setFileProgress(null);
      setResults(out);
      const failed = out.filter((r) => !r.ok).length;
      const _b = (typeof window !== "undefined" ? (window as any).AndroidGallery : null);
      if (_b && typeof _b.showBackupResult === "function") {
        const failedNames = out.filter((r) => !r.ok).map((r) => r.name + ": " + r.error).join("; ");
        _b.showBackupResult(out.length - failed, failed, failedNames);
      } else {
        const failedNames = out.filter((r) => !r.ok).map((r) => r.name + ": " + r.error).join("; ");
        backupNotify.showBackupResultNotification(out.length - failed, failed, failedNames);
      }
      if (_b && typeof _b.backupCompleted === "function") _b.backupCompleted();
      const deleted = deleteAfter ? out.filter((r) => r.ok).length : 0;
      setMessage(
        failed
          ? `${out.length - failed} of ${out.length} files sent. ${failed} failed. ${deleted} deleted from the device.`
          : deleteAfter
            ? `All ${out.length} files sent and deleted from the device.`
            : `All ${out.length} files sent. Files were kept on this device.`,
      );
      return failed === 0;
    } catch (e) {
      setError(e instanceof Error ? e.message : "Backup failed.");
      return false;
    } finally {
      setFileProgress(null);
      setBusy(false);
    }
  }

  async function runPicked(files: File[]): Promise<boolean> {
    if (!files.length) return true;
    const sent = loadSent();
    const toSend = files.filter((f) => !sent.has(fileSignature(f)));
    if (toSend.length === 0) {
      setMessage("No new files to back up. Everything selected was already sent.");
      return true;
    }
    const resumeCount = uploadMode === "fast" ? 0 : toSend.filter((f) => !!backupResume.readResume(fileSignature(f))).length;
    const resumeNote = resumeCount > 0 ? ` (${resumeCount} will resume from saved progress)` : "";
    const okToSend = window.confirm(`Send ${toSend.length} new files${resumeNote}? Files cannot be deleted automatically in this browser.`);
    if (!okToSend) {
      setMessage("Backup cancelled.");
      return true;
    }
    setBusy(true);
    setError(null);
    setMessage(null);
    setResults([]);
    const out: UploadResult[] = [];
    setRunProgress({ done: 0, total: toSend.length, current: toSend[0].name });
    if (!getAndroidBridge()) {
      backupNotify.resetProgressNotification();
      backupNotify.showBackupProgressNotification(0, toSend.length, toSend[0].name, 0, toSend[0].size, true);
      if (keepAliveEnabled) bgKeepAlive.startBackgroundKeepAlive(`Backing up (1/${toSend.length})`);
    }
    for (let i = 0; i < toSend.length; i += 1) {
      const file = toSend[i];
      setRunProgress({ done: i, total: toSend.length, current: file.name });
      const ctrl = new AbortController();
      cancelRef.current = ctrl;
      setCancelling(false);
      let res: { ok: boolean; error: string } = { ok: false, error: "Upload failed." };
      try {
        res = await uploadOne(file, undefined, (loaded, total) => emitFileProgress(file.name, loaded, total), ctrl.signal, uploadMode === "fast" ? undefined : fileSignature(file));
      } catch (e) {
        res = { ok: false, error: ctrl.signal.aborted ? "Cancelled." : e instanceof Error ? e.message : "Upload failed." };
      } finally {
        if (cancelRef.current === ctrl) cancelRef.current = null;
      }
      const { ok, error: err } = res;
      if (ok) emitFileProgress(file.name, file.size, file.size, true);
      if (ok) {
        sent.add(fileSignature(file));
        saveSent(sent);
      }
      out.push({ name: file.name, ok, error: ok ? "" : err });
    }
    setRunProgress({ done: toSend.length, total: toSend.length, current: "" });
    setFileProgress(null);
    setResults(out);
    const failed = out.filter((r) => !r.ok).length;
    if (!getAndroidBridge()) {
      const failedNames = out.filter((r) => !r.ok).map((r) => r.name + ": " + r.error).join("; ");
      backupNotify.showBackupResultNotification(out.length - failed, failed, failedNames);
    }
    setMessage(
      failed
        ? `${out.length - failed} of ${out.length} files sent. ${failed} failed.`
        : `All ${out.length} files sent.`,
    );
    setBusy(false);
    return failed === 0;
  }

  useEffect(() => {
    if (!autoEnabled) {
      return;
    }
    if (autoStartPending) {
      return;
    }
    if (useAndroidFolders ? !enabledAndroidFolders.length : !enabledFsFolders.length || !supportsFsAccess) {
      notifyAndroidBackupIdle();
      return;
    }
    if (!autoReady) {
      notifyAndroidBackupIdle();
      return;
    }
    let cancelled = false;

    const check = async () => {
      if (cancelled) return;
      // Do not run or mark an attempt while the app or tab is in the background.
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      const now = new Date();
      const today = localDayKey(now);
      let lastRun: string | null = null;
      let lastAttempt: string | null = null;
      try {
        lastRun = localStorage.getItem("backup_last_run");
        lastAttempt = localStorage.getItem("backup_last_attempt");
      } catch {
        /* ignore */
      }
      if (!isBackupDue(now, autoTime, lastRun, lastAttempt)) {
        setAutoNeedsPerm(false);
        notifyAndroidBackupIdle();
        return;
      }
      let allGrantedNow = false;
      if (useAndroidFolders) {
        allGrantedNow = enabledAndroidFolders.some((f) => f.hasRead !== false);
      } else if (enabledFsFolders.length > 0) {
        const livePerms = await refreshFsPermissions(folderHandles, permMode);
        allGrantedNow = enabledFsFolders.every(({ index }) => livePerms[index] === "granted");
      }
      if (!allGrantedNow) {
        setAutoNeedsPerm(true);
        if (!getAndroidBridge()) {
          try {
            if (localStorage.getItem("backup_perm_notified") !== today) {
              localStorage.setItem("backup_perm_notified", today);
              backupNotify.showReminderNotification("Tap to allow folder access and start today's backup.");
            }
          } catch {
            /* ignore */
          }
        }
        notifyAndroidBackupIdle();
        return;
      }
      setAutoNeedsPerm(false);
      try {
        localStorage.setItem("backup_last_attempt", today);
      } catch {
        /* ignore */
      }
      const ok = await runBackupAll(true);
      if (ok) {
        try {
          localStorage.setItem("backup_last_run", today);
        } catch {
          /* ignore */
        }
        setLastAutoRun(today);
      }
      notifyAndroidBackupIdle();
    };

    void check();
    const id = window.setInterval(() => void check(), 60000);
    // Also set a precise timeout for the next upcoming scheduled minute while the app is open.
    let exactTimer: number | null = null;
    try {
      const now = new Date();
      const target = scheduledForDay(now, autoTime);
      if (target && target.getTime() > now.getTime()) {
        const delayMs = Math.min(2147483647, target.getTime() - now.getTime() + 500);
        exactTimer = window.setTimeout(() => void check(), delayMs);
      }
    } catch {
      /* ignore */
    }
    const onVisible = () => {
      if (document.visibilityState === "visible") void check();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      window.clearInterval(id);
      if (exactTimer !== null) window.clearTimeout(exactTimer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [autoEnabled, autoTime, autoStartPending, folderHandles, permMode, refreshFsPermissions, androidFolders, folderEnabled, useAndroidFolders, supportsFsAccess, autoReady, mode, botStatus, savedBotChat, backupChatId, activeAccountId]);

  // Headless scheduled alarm (or notification tap) opens ?view=backup&autostart=1.
  // Wait for folders, bot/account state to finish loading before deciding to run or skip.
  useEffect(() => {
    if (!autoStartPending || autoStartRanRef.current) return;
    const b = getAndroidBridge();
    if (useAndroidFolders && !b) return;
    if (busy || botLoading || accountLoading || (useAndroidFolders && !androidFoldersLoaded)) return;
    if (!hasAnyFolder || !autoReady) {
      const reason = !hasAnyFolder
        ? "Skipped: no enabled backup folder"
        : "Skipped: bot/account or chat not connected";
      if (b && typeof b.reportScheduledSkip === "function") b.reportScheduledSkip(reason);
      else notifyAndroidBackupIdle();
      refreshScheduleDebug();
      return;
    }
    autoStartRanRef.current = true;
    setAutoStartPending(false);
    try {
      const url = new URL(window.location.href);
      url.searchParams.delete("autostart");
      window.history.replaceState(null, "", url.toString());
    } catch {
      /* ignore */
    }
    const today = localDayKey(new Date());
    // If today's backup already finished, stop immediately (changing the schedule time clears this).
    try {
      if (localStorage.getItem("backup_last_run") === today) {
        if (b && typeof b.reportScheduledSkip === "function") b.reportScheduledSkip("Skipped: already ran today");
        else notifyAndroidBackupIdle();
        refreshScheduleDebug();
        return;
      }
    } catch {
      /* ignore */
    }
    try {
      localStorage.setItem("backup_last_attempt", today);
    } catch {
      /* ignore */
    }
    void (async () => {
      const ok = await runBackupAll(true);
      if (ok) {
        try {
          localStorage.setItem("backup_last_run", today);
        } catch {
          /* ignore */
        }
        setLastAutoRun(today);
      }
      refreshScheduleDebug();
      notifyAndroidBackupIdle();
    })();
  }, [autoStartPending, busy, botLoading, accountLoading, androidFoldersLoaded, androidFolders, folderHandles, autoReady, mode, botStatus, backupChatId, refreshScheduleDebug]);

  if (botLoading || accountLoading) {
    return (
      <div className="center-screen">
        <Spinner />
      </div>
    );
  }

  // Chat selector shown beside each folder.
  function renderFolderChatPicker(key: string) {
    const own = folderChats[key] || null;
    const fallbackLabel = fallbackChat ? `Top chat (${fallbackChat.title})` : "Choose chat";
    const options = mode === "bot" ? botChats : chats.map((c) => ({ id: c.id, title: c.title }));
    if (own && !options.some((c) => c.id === own.id)) options.unshift(own);
    return (
      <select
        className="input"
        aria-label="Chat for this folder"
        style={{ marginLeft: 8, maxWidth: 220 }}
        value={own ? own.id : ""}
        onChange={(e) => {
          const v = e.target.value;
          if (v === "__new__") {
            const raw = window.prompt("Chat ID of the group or channel (for example -1001234567890):");
            if (raw) void addBotChatForFolder(key, raw);
            return;
          }
          if (!v) {
            setFolderChat(key, null);
            return;
          }
          const c = options.find((x) => x.id === v);
          setFolderChat(key, { id: v, title: c?.title || v });
        }}
        disabled={busy || (mode === "bot" ? !botConnected : !accountConnected)}
      >
        <option value="">{fallbackLabel}</option>
        {options.map((c) => (
          <option key={c.id} value={c.id}>
            {c.title}
          </option>
        ))}
        {mode === "bot" ? <option value="__new__">+ Add chat ID…</option> : null}
      </select>
    );
  }

  const filteredChats = chats.filter((c) => {
    const f = chatFilter.trim().toLowerCase();
    if (!f) return true;
    return c.title.toLowerCase().includes(f) || (c.username || "").toLowerCase().includes(f);
  });

  return (
    <div className="app">
      <header className="app-header">
        <div className="brand">
          <div className="brand-text">
            <div className="brand-title">Backup to Telegram</div>
            <div className="brand-sub">Send folders to a chat</div>
          </div>
        </div>
        <div className="header-actions">
          <button type="button" className="btn btn-secondary" onClick={() => void onSiteLogout()}>
            Log out
          </button>
        </div>
      </header>

      {busy
        ? (() => {
            const total = fileProgress ? Math.max(1, fileProgress.total) : 0;
            const loaded = fileProgress ? Math.max(0, Math.min(fileProgress.loaded, total)) : 0;
            const pct = total ? Math.round((loaded / total) * 100) : 0;
            return (
              <div
                role="status"
                aria-live="polite"
                style={{
                  position: "sticky",
                  top: 0,
                  zIndex: 50,
                  background: "#111827",
                  color: "#fff",
                  padding: "10px 16px",
                  boxShadow: "0 2px 8px rgba(0,0,0,0.25)",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", fontSize: 13 }}>
                  <strong>Backup running</strong>
                  {progress ? (
                    <span>
                      File {Math.min(progress.total, progress.done + (fileProgress ? 1 : 0))} of {progress.total}
                    </span>
                  ) : null}
                  <span style={{ marginLeft: "auto", opacity: 0.85 }}>Keep this tab open while files are sending.</span>
                </div>
                {fileProgress ? (
                  <>
                    <div style={{ fontSize: 13, marginTop: 6, wordBreak: "break-all" }}>{fileProgress.name}</div>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 4 }}>
                      <div
                        role="progressbar"
                        aria-label="File upload progress"
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-valuenow={pct}
                        style={{ height: 10, flex: 1, background: "rgba(255,255,255,0.25)", borderRadius: 5, overflow: "hidden" }}
                      >
                        <div style={{ height: "100%", width: `${pct}%`, background: "#3b82f6", transition: "width 0.2s linear" }} />
                      </div>
                      <span style={{ fontSize: 12, whiteSpace: "nowrap" }}>
                        {mbText(loaded)} / {mbText(total)} MB ({pct}%)
                      </span>
                    </div>
                  </>
                ) : (
                  <div style={{ fontSize: 12, marginTop: 4, opacity: 0.85 }}>Preparing files\u2026</div>
                )}
              </div>
            );
          })()
        : null}

      <main className="content">
        {error ? <div className="error-box">{error}</div> : null}
        {message ? <div className="empty-state" style={{ padding: 12 }}>{message}</div> : null}
        {mode === "bot" && botStatus?.stale ? <div className="error-box">The saved bot token could not be read. Connect the bot again.</div> : null}

        {unfinishedResumes.length > 0 ? (
          <section className="card" style={{ margin: 16, padding: 16 }}>
            <h3>Unfinished uploads ({unfinishedResumes.length})</h3>
            <p style={{ fontSize: 13, marginBottom: 8 }}>
              These uploads stopped before finishing. {useAndroidFolders ? "Run backup again to continue automatically from where it stopped." : "Select the same file again to continue from where it stopped."} Progress is cleared automatically once the file finishes.
            </p>
            <ul style={{ listStyle: "none", padding: 0, margin: 0 }}>
              {unfinishedResumes.map(({ key, record }) => {
                const name = record.fileName || record.split?.name || key.split("|")[0] || "file";
                const totalBytes = record.split?.totalSize || record.totalSize || 0;
                const doneBytes = backupResume.computeUploadedBytes(record);
                const pct = totalBytes > 0 ? Math.min(100, Math.round((doneBytes / totalBytes) * 100)) : 0;
                const partText = record.split ? ` · Part ${Math.min(record.split.count, (record.partsDone || 0) + 1)} of ${record.split.count}` : "";
                return (
                  <li key={key} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, padding: "6px 0", borderTop: "1px solid var(--border, #e5e7eb)" }}>
                    <div style={{ minWidth: 0, fontSize: 13 }}>
                      <div style={{ fontWeight: 600, wordBreak: "break-all" }}>{name}</div>
                      <div style={{ opacity: 0.8 }}>
                        {totalBytes > 0 ? `${formatBytesShort(doneBytes)} / ${formatBytesShort(totalBytes)} (${pct}%)` : "In progress"}
                        {partText}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      disabled={busy}
                      onClick={() => {
                        backupResume.clearResume(key);
                        refreshResumes();
                        setMessage(`Cleared saved progress for ${name}.`);
                      }}
                    >
                      Discard
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>
        ) : null}

        {!getAndroidBridge() ? (
          <section className="card" style={{ margin: 16, padding: 16 }}>
            <h3>Phone notifications &amp; background</h3>
            {backupNotify.isWebNotifySupported() ? (
              webNotifPerm === "granted" ? (
                <div style={{ fontSize: 13 }}>
                  <p style={{ margin: "0 0 8px" }}>
                    Enabled. Backup start, progress, and completion show in your phone notification bar.
                  </p>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={async () => {
                      setNotifTestMsg("Sending test notification…");
                      const res = await backupNotify.showTestNotification();
                      setNotifTestMsg(res.ok ? "Test notification sent! Check your phone notification bar." : `Failed: ${res.error}`);
                    }}
                  >
                    Send test notification
                  </button>
                  {notifTestMsg ? <p style={{ margin: "8px 0 0", opacity: 0.9 }}>{notifTestMsg}</p> : null}
                </div>
              ) : webNotifPerm === "denied" ? (
                <p style={{ fontSize: 13, margin: 0 }}>
                  Notifications are blocked in Chrome. Tap the lock/site icon next to the address bar → Permissions → Notifications → Allow.
                </p>
              ) : (
                <div style={{ fontSize: 13 }}>
                  <p style={{ margin: "0 0 8px" }}>
                    Turn on notifications to see backup progress and completion directly in your phone notification bar.
                  </p>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={async () => {
                      setNotifTestMsg(null);
                      const perm = await backupNotify.requestWebNotifyPermission();
                      setWebNotifPerm(perm);
                      if (perm === "granted") {
                        const res = await backupNotify.showTestNotification();
                        setNotifTestMsg(res.ok ? "Enabled! Test notification sent." : `Permission granted, but failed: ${res.error}`);
                      }
                    }}
                  >
                    Enable phone notifications
                  </button>
                  {notifTestMsg ? <p style={{ margin: "8px 0 0", opacity: 0.9 }}>{notifTestMsg}</p> : null}
                </div>
              )
            ) : (
              <p style={{ fontSize: 13, margin: 0 }}>This browser does not support web notifications.</p>
            )}
            <label style={{ display: "flex", alignItems: "flex-start", gap: 8, marginTop: 12, fontSize: 13 }}>
              <input
                type="checkbox"
                checked={keepAliveEnabled}
                onChange={(e) => setKeepAliveEnabled(e.target.checked)}
                style={{ marginTop: 2 }}
              />
              <span>
                <strong>Keep running in background (beta):</strong> uses a silent audio session so Android Chrome keeps this tab active when you switch apps and shows progress on the lock screen. May pause music/video apps while uploading.
              </span>
            </label>
            <p style={{ fontSize: 12, opacity: 0.78, margin: "8px 0 0" }}>
              Tip for Android: set <strong>Chrome → Battery → Unrestricted</strong> and add this site to your home screen for fewer pauses. If Android still closes the tab, re-select the same file to resume from where it stopped.
            </p>
          </section>
        ) : null}

        <section className="card" style={{ margin: 16, padding: 16 }}>
          <h3>Backup mode</h3>
          <label style={{ display: "block", marginBottom: 4 }}>
            <input type="radio" name="backup-mode" checked={mode === "bot"} onChange={() => setMode("bot")} /> Bot (files larger than 19 MB are split into parts; the bot must be an admin in the chat)
          </label>
          <label style={{ display: "block" }}>
            <input type="radio" name="backup-mode" checked={mode === "account"} onChange={() => setMode("account")} /> Account (files larger than 2 GB are split into parts; your account must be able to post in the chat)
          </label>
        </section>

        <section className="card" style={{ margin: 16, padding: 16 }}>
          <h3>After backup</h3>
          <label style={{ display: "block", marginBottom: 4 }}>
            <input type="radio" name="backup-action" checked={backupAction === "delete"} onChange={() => setBackupAction("delete")} /> Backup and delete: send files to Telegram, then delete them from this device
          </label>
          <label style={{ display: "block" }}>
            <input type="radio" name="backup-action" checked={backupAction === "keep"} onChange={() => setBackupAction("keep")} /> Only backup: send files to Telegram and keep them on this device
          </label>
          <p style={{ fontSize: 12, color: "#666", marginTop: 8 }}>This choice is used by "Back up now", "Trigger backup now" and the daily auto-backup.</p>
        </section>

        <section className="card" style={{ margin: 16, padding: 16 }}>
          <h3>Upload speed &amp; resume</h3>
          <label style={{ display: "block", marginBottom: 6 }}>
            <input
              type="radio"
              name="backup-upload-mode"
              checked={uploadMode === "resumable"}
              onChange={() => setUploadMode("resumable")}
              disabled={busy}
            />{" "}
            <strong>Resumable (async progress tracking):</strong> saves progress asynchronously in the background without blocking uploads, so if the app closes or loses internet, it continues from the last saved checkpoint.
          </label>
          <label style={{ display: "block" }}>
            <input
              type="radio"
              name="backup-upload-mode"
              checked={uploadMode === "fast"}
              onChange={() => setUploadMode("fast")}
              disabled={busy}
            />{" "}
            <strong>Fast upload (no resume tracking):</strong> maximum upload speed (8 parallel streams, zero checkpoint tracking, direct RAM buffer up to 150 MB on Android). If stopped early, the current file starts over.
          </label>
          <p style={{ fontSize: 12, color: "#666", marginTop: 8, marginBottom: 0 }}>
            Applies to both web app and Android APK for manual backups and daily auto-backup.
          </p>
        </section>

        {mode === "bot" ? (
          <section className="card" style={{ margin: 16, padding: 16 }}>
            <h3>Bot connection</h3>
            {botConnected ? (
              <>
                <p>
                  Connected as <strong>{botStatus?.user?.name || "bot"}</strong>
                  {botStatus?.user?.username ? ` (@${botStatus.user.username})` : ""}
                </p>
                <button type="button" className="btn btn-secondary" onClick={() => void disconnectBot()} disabled={busy}>
                  Disconnect bot
                </button>
              </>
            ) : (
              <>
                <p>Paste the bot token from @BotFather. The token is saved in this browser only and never goes to our server.</p>
                <input
                  className="input"
                  type="password"
                  placeholder="123456789:AA…"
                  value={tokenInput}
                  onChange={(e) => setTokenInput(e.target.value)}
                  style={{ marginBottom: 8 }}
                />
                {botError ? <div className="error-box">{botError}</div> : null}
                <button type="button" className="btn btn-primary" onClick={() => void connectBot()} disabled={connecting || busy}>
                  {connecting ? <Spinner small /> : null} Connect bot
                </button>
              </>
            )}
          </section>
        ) : (
          <section className="card" style={{ margin: 16, padding: 16 }}>
            <h3>Telegram account</h3>
            {accountConnected ? (
              <>
                <p>Connected as <strong>{(accountStatus?.accounts || []).find((a) => a.id === activeAccountId)?.name || accountStatus?.user?.name || "Telegram user"}</strong>. Backup will send through this account.</p>
                {(accountStatus?.accounts || []).filter((a) => !String(a?.id || "").startsWith("bot:")).length > 1 ? (
                  <ul style={{ listStyle: "none", padding: 0, marginTop: 8 }}>
                    {(accountStatus?.accounts || []).filter((a) => !String(a?.id || "").startsWith("bot:")).map((a) => (
                      <li key={a.id} style={{ marginBottom: 6, display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                        <strong>{a.name}</strong>
                        {a.username ? <span>(@{a.username})</span> : null}
                        {a.id === activeAccountId ? (
                          <span style={{ color: "green" }}>active</span>
                        ) : (
                          <button type="button" className="btn btn-secondary" onClick={() => { setActiveAccountId(a.id); try { localStorage.setItem("backup_account_id", a.id); } catch {} setBackupChatId(null); setBackupChatTitle(null); localStorage.removeItem("backup_chat_id"); localStorage.removeItem("backup_chat_title"); saveFolderChats({}); setFolderChats({}); setMessage("Account switched. Select a backup chat."); }}>
                            Use this account
                          </button>
                        )}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </>
            ) : (
              <p>Connect your Telegram account on the Gallery page first. Then come back here.</p>
            )}
          </section>
        )}

        {mode === "bot" ? (
          <section className="card" style={{ margin: 16, padding: 16 }}>
            <h3>Backup chat</h3>
            {botChat ? (
              <>
                <p>
                  Selected chat: <strong>{botChat.title}</strong> ({botChat.id})
                </p>
                <p style={{ fontSize: 12, color: "#666" }}>The bot must be able to send messages to this chat. For a group, add the bot and make it an admin.</p>
              </>
            ) : (
              <p>No chat selected yet.</p>
            )}
            <div style={{ display: "flex", gap: 8, marginTop: 8, flexWrap: "wrap" }}>
              <input
                className="input"
                placeholder="Chat ID (e.g. -1001234567890)"
                value={chatIdInput}
                onChange={(e) => setChatIdInput(e.target.value)}
                style={{ flex: 1, minWidth: 200 }}
              />
              <button type="button" className="btn btn-primary" onClick={() => void saveChat()} disabled={savingChat || busy || !botConnected}>
                {savingChat ? <Spinner small /> : null} Save chat
              </button>
            </div>
            <p style={{ fontSize: 12, color: "#666", marginTop: 8 }}>
              Send a message to the bot in the target chat, or use @userinfobot to get the chat ID. The bot must be an admin in groups and channels.
            </p>
          </section>
        ) : (
          <section className="card" style={{ margin: 16, padding: 16 }}>
            <h3>Backup chat</h3>
            {backupChatId ? (
              <>
                <p>
                  Selected chat: <strong>{backupChatTitle || backupChatId}</strong> ({backupChatId})
                </p>
                <p style={{ fontSize: 12, color: "#666" }}>Make sure you can send messages to this chat. Otherwise backup will fail.</p>
                <button type="button" className="btn btn-secondary" onClick={clearAccountChat} disabled={busy}>
                  Change chat
                </button>
              </>
            ) : (
              <>
                <p>Choose the chat where files will be sent.</p>
                <input
                  className="input"
                  placeholder="Filter chats…"
                  value={chatFilter}
                  onChange={(e) => setChatFilter(e.target.value)}
                  style={{ marginBottom: 8 }}
                />
                {loadingChats ? (
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <Spinner small /> Loading chats…
                  </div>
                ) : (
                  <ul className="chat-list" style={{ maxHeight: 240, overflow: "auto", paddingLeft: 0 }}>
                    {filteredChats.map((chat) => (
                      <li key={chat.id} style={{ listStyle: "none", marginBottom: 4 }}>
                        <button type="button" className="btn btn-secondary" style={{ width: "100%", textAlign: "left" }} onClick={() => chooseAccountChat(chat)} disabled={busy}>
                          {chat.title}
                          {chat.username ? ` (@${chat.username})` : ""}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </>
            )}
          </section>
        )}

        <section className="card" style={{ margin: 16, padding: 16 }}>
          <h3>Folders to back up</h3>
          <p>
            Choose one or more folders. Every file in them (and in subfolders) will be sent.
            {" Files larger than the limit are split into parts and sent to Telegram. The gallery joins the parts and plays or downloads them as one file."}
          </p>
          <p>
            Each folder has its own chat selector. A folder sends its files to the chat you pick beside it. A folder without its own chat sends to the top backup chat.
          </p>
          <p>
            Untick a folder to skip its files in the backup. Only ticked folders are sent by "Back up now" and the daily auto-backup.
          </p>

          {useAndroidFolders ? (
            <>
              <button type="button" className="btn btn-primary" onClick={addAndroidFolder} disabled={busy || (mode === "bot" ? !botConnected : !accountConnected)}>
                Add folder
              </button>

              {androidFolders.length ? (
                <ul style={{ marginTop: 12, paddingLeft: 18 }}>
                  {androidFolders.map((f) => (
                    <li key={f.id} style={{ marginBottom: 6 }}>
                      <label title="Send this folder in the backup">
                        <input
                          type="checkbox"
                          aria-label={`Back up folder ${f.name}`}
                          checked={isFolderEnabled(androidFolderKey(f.id))}
                          onChange={(e) => setFolderEnabledKey(androidFolderKey(f.id), e.target.checked)}
                          disabled={busy}
                        />{" "}
                        <strong>{f.name}</strong>
                      </label>
                      {f.hasRead === false ? (
                        <span style={{ color: "#b91c1c", fontSize: 12 }}> — permission lost</span>
                      ) : (
                        <span style={{ color: "#15803d", fontSize: 12 }}> — access saved</span>
                      )}
                      {renderFolderChatPicker(androidFolderKey(f.id))}
                      {f.hasRead === false ? (
                        <button type="button" className="btn btn-secondary" style={{ marginLeft: 8 }} onClick={addAndroidFolder} disabled={busy}>
                          Re-grant access
                        </button>
                      ) : null}
                      <button type="button" className="btn btn-secondary" style={{ marginLeft: 8 }} onClick={() => removeAndroidFolder(f.id)} disabled={busy}>
                        Remove
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p style={{ marginTop: 8 }}>No folders selected yet.</p>
              )}

              <div style={{ display: "flex", gap: 8, marginTop: 12, flexWrap: "wrap" }}>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => void runBackupAll(false)}
                  disabled={
                    busy ||
                    !hasAnyFolder ||
                    missingFolderChat ||
                    (mode === "bot" ? !botConnected : !accountConnected)
                  }
                >
                  {busy ? <Spinner small /> : null} Back up now
                </button>
                <button type="button" className="btn btn-secondary" onClick={clearAndroidFolders} disabled={busy || !androidFolders.length}>
                  Remove all folders
                </button>
                <button type="button" className="btn btn-secondary" onClick={() => { localStorage.removeItem("backup_sent"); setMessage("Sent list cleared. Files can be backed up again."); }} disabled={busy}>
                  Clear sent list
                </button>
              </div>
            </>
          ) : supportsFsAccess ? (
            <>
              <button type="button" className="btn btn-primary" onClick={() => void chooseFolder()} disabled={busy || (mode === "bot" ? !botConnected : !accountConnected)}>
                {busy ? <Spinner small /> : null} Add folder
              </button>

              {folderHandles.length ? (
                <ul style={{ marginTop: 12, paddingLeft: 18 }}>
                  {folderHandles.map((h, i) => (
                    <li key={i} style={{ marginBottom: 6 }}>
                      <label title="Send this folder in the backup">
                        <input
                          type="checkbox"
                          aria-label={`Back up folder ${h.name}`}
                          checked={isFolderEnabled(fsFolderKey(h))}
                          onChange={(e) => setFolderEnabledKey(fsFolderKey(h), e.target.checked)}
                          disabled={busy}
                        />{" "}
                        <strong>{h.name}</strong>
                      </label>
                      {" — "}permission: {permissions[i] || "checking"}
                      {renderFolderChatPicker(fsFolderKey(h))}
                      {permissions[i] !== "granted" ? (
                        <button type="button" className="btn btn-secondary" style={{ marginLeft: 8 }} onClick={() => void grantFolderPermission(i)} disabled={busy}>
                          Grant access
                        </button>
                      ) : null}
                      <button type="button" className="btn btn-secondary" style={{ marginLeft: 8 }} onClick={() => void removeFolder(i)} disabled={busy}>
                        Remove
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p style={{ marginTop: 8 }}>No folders selected yet.</p>
              )}

              {autoNeedsPerm ? (
                <div className="empty-state" style={{ padding: 10, marginTop: 10, textAlign: "left" }}>
                  <strong>Daily backup is waiting for folder permission.</strong> Tap <strong>Back up now</strong> below to allow access and start today&apos;s backup.
                </div>
              ) : null}

              <div style={{ display: "flex", gap: 8, marginTop: 12, flexWrap: "wrap" }}>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => void runBackupAll(false)}
                  disabled={
                    busy ||
                    !hasAnyFolder ||
                    missingFolderChat ||
                    (mode === "bot" ? !botConnected : !accountConnected)
                  }
                >
                  {busy ? <Spinner small /> : null} Back up now
                </button>
                <button type="button" className="btn btn-secondary" onClick={() => void removeAllFolders()} disabled={busy || !folderHandles.length}>
                  Remove all folders
                </button>
                <button type="button" className="btn btn-secondary" onClick={() => { localStorage.removeItem("backup_sent"); setMessage("Sent list cleared. Files can be backed up again."); }} disabled={busy}>
                  Clear sent list
                </button>
              </div>
              <p style={{ fontSize: 12, opacity: 0.78, marginTop: 8, marginBottom: 0 }}>
                In Chrome/Edge desktop, choose <strong>Allow on every visit</strong> when prompted (works best when installed via <strong>Add to Home screen / Install app</strong>) so automatic backups run without re-asking. Selecting <strong>Only backup</strong> requests read-only access. On Android, only the native Android APK can keep folder access permanently across restarts.
              </p>
            </>
          ) : (
            <p>This browser does not support folder access or deleting files. You can still select files below; they will be sent but not deleted.</p>
          )}

          {true ? (
            <div style={{ marginTop: 16, borderTop: "1px solid #e5e7eb", paddingTop: 12 }}>
              <p style={{ marginBottom: 8 }}><strong>Or select specific files</strong></p>
              <input
                type="file"
                multiple
                onChange={(e) => setPickedFiles(Array.from(e.target.files || []))}
                style={{ marginBottom: 8 }}
                disabled={busy}
              />
              <p>{pickedFiles.length} file(s) selected.</p>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void runPicked(pickedFiles)}
                disabled={
                  busy ||
                  pickedFiles.length === 0 ||
                  (mode === "bot" ? !botConnected || !botChat : !accountConnected || !backupChatId)
                }
              >
                {busy ? <Spinner small /> : null} Back up selected files
              </button>
            </div>
          ) : null}

          {!busy &&
          (() => {
            const topMissing = mode === "bot" ? !botChat : !backupChatId;
            const chatMissing = foldersUseChats ? missingFolderChat || (!hasAnyFolder && topMissing) : topMissing;
            return mode === "bot"
              ? !botConnected || chatMissing || !hasAnyFolder || !hasGrantedAny
              : !accountConnected || chatMissing || !hasAnyFolder || !hasGrantedAny;
          })() ? (
            <p style={{ marginTop: 8, fontSize: 12, color: "#b91c1c" }}>
              {(() => {
                const topMissing = mode === "bot" ? !botChat : !backupChatId;
                const chatMissing = foldersUseChats ? missingFolderChat || (!hasAnyFolder && topMissing) : topMissing;
                if (mode === "bot") {
                  if (!botConnected) return "Connect the bot first.";
                  if (chatMissing) {
                    return missingFolderChat
                      ? "Choose a chat for each folder, or save a top backup chat first."
                      : "Save a backup chat first.";
                  }
                  if (!hasAnyFolder) return "Add at least one folder to enable backup.";
                  return "Grant access to at least one folder to enable backup.";
                }
                if (!accountConnected) return "Connect your Telegram account on the Gallery page first.";
                if (chatMissing) {
                  return missingFolderChat
                    ? "Choose a chat for each folder, or select a top backup chat first."
                    : "Select a backup chat above to enable backup.";
                }
                if (!hasAnyFolder) return "Add at least one folder to enable backup.";
                return "Grant access to at least one folder to enable backup.";
              })()}
            </p>
          ) : null}

          {progress ? (
            <p style={{ marginTop: 8 }}>
              File {Math.min(progress.total, progress.done + (fileProgress ? 1 : 0))} of {progress.total}
            </p>
          ) : null}

          {fileProgress ? (
            (() => {
              const total = Math.max(1, fileProgress.total);
              const loaded = Math.max(0, Math.min(fileProgress.loaded, total));
              const pct = Math.round((loaded / total) * 100);
              return (
                <div style={{ marginTop: 6 }} aria-live="polite">
                  <div style={{ fontSize: 13, wordBreak: "break-all" }}>
                    <strong>{fileProgress.name}</strong>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 4 }}>
                    <div
                      role="progressbar"
                      aria-label="File upload progress"
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={pct}
                      style={{ height: 10, flex: 1, background: "#e5e7eb", borderRadius: 5, overflow: "hidden" }}
                    >
                      <div style={{ height: "100%", width: `${pct}%`, background: "#2563eb", transition: "width 0.2s linear" }} />
                    </div>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => {
                        setCancelling(true);
                        cancelRef.current?.abort();
                      }}
                      disabled={cancelling}
                    >
                      {cancelling ? "Cancelling…" : "Cancel this file"}
                    </button>
                  </div>
                  <div style={{ fontSize: 12, marginTop: 3 }}>
                    {mbText(loaded)} MB / {mbText(total)} MB ({pct}%)
                  </div>
                </div>
              );
            })()
          ) : null}

          {results.length ? (
            <ul style={{ marginTop: 8, paddingLeft: 18 }}>
              {results.map((r, i) => (
                <li key={i} style={{ color: r.ok ? "inherit" : "#b91c1c" }}>
                  {r.name}: {r.ok ? "sent" : r.error === "Cancelled." ? "cancelled" : r.error}
                </li>
              ))}
            </ul>
          ) : null}
        </section>

        <section className="card" style={{ margin: 16, padding: 16 }}>
          <h3>Daily schedule</h3>
          {useAndroidFolders ? (
            <>
              <p>At the chosen time, the Android app starts a background backup service automatically — even if the app is closed — and stops it immediately when finished.</p>
              <p>The time uses this phone&apos;s local clock. Scheduled backups automatically re-arm after a phone restart or app update.</p>
            </>
          ) : (
            <>
              <p>This only runs while this page is open. It runs once per day after the chosen time, including if the device was off at that time and the browser is opened later.</p>
              <p>The time uses this device's local clock. Auto-backup needs folder access in the browser (for example desktop Chrome). On mobile browsers, use the app for reminders or run the backup manually.</p>
            </>
          )}
          <label style={{ display: "block", marginBottom: 8 }}>
            <input type="checkbox" checked={autoEnabled} onChange={(e) => setAutoEnabled(e.target.checked)} /> Enable daily auto-backup
          </label>
          <label style={{ display: "block", marginBottom: 8 }}>
            Time:
            <input
              type="time"
              value={autoTime}
              onChange={(e) => {
                const nextTime = e.target.value;
                setAutoTime(nextTime);
                // If user moves the schedule to a future minute today, clear today's latch so it fires cleanly.
                try {
                  const now = new Date();
                  const today = localDayKey(now);
                  const target = scheduledForDay(now, nextTime);
                  if (target && target.getTime() > now.getTime()) {
                    if (localStorage.getItem("backup_last_attempt") === today) localStorage.removeItem("backup_last_attempt");
                    if (localStorage.getItem("backup_last_run") === today) {
                      localStorage.removeItem("backup_last_run");
                      setLastAutoRun("");
                    }
                  }
                } catch {
                  /* ignore */
                }
              }}
              style={{ marginLeft: 8 }}
            />
          </label>
          <p style={{ fontSize: 12, color: "#666", marginBottom: 4 }}>Last auto-backup: {lastAutoRun || "never"}</p>
          {useAndroidFolders && scheduleDebug ? (
            <div style={{ fontSize: 12, color: "#475569", background: "#f1f5f9", borderRadius: 8, padding: "8px 10px", marginBottom: 10 }}>
              <div>
                <strong>Next alarm:</strong> {scheduleDebug.enabled ? (scheduleDebug.nextText || "pending") : "off"}
                {scheduleDebug.mode ? ` · mode: ${scheduleDebug.mode}` : ""}
              </div>
              {scheduleDebug.lastFiredText ? (
                <div><strong>Last fired:</strong> {scheduleDebug.lastFiredText}</div>
              ) : null}
              {scheduleDebug.lastStatus ? (
                <div><strong>Last status:</strong> {scheduleDebug.lastStatus}</div>
              ) : null}
            </div>
          ) : null}
          {useAndroidFolders && autoEnabled && notifPermission === "denied" ? (
            <div className="error-box" style={{ marginBottom: 8 }}>
              <p style={{ marginTop: 0 }}>Notifications are off for this app. Progress and status alerts cannot show until you allow notifications.</p>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => {
                  const b = getAndroidBridge();
                  try {
                    if (b && typeof b.requestNotificationPermission === "function") b.requestNotificationPermission();
                  } catch {
                    /* ignore */
                  }
                  window.setTimeout(refreshNotifPermission, 800);
                  window.setTimeout(refreshNotifPermission, 2000);
                }}
              >
                Allow notifications
              </button>
              <button
                type="button"
                className="btn btn-secondary"
                style={{ marginLeft: 8 }}
                onClick={() => {
                  const b = getAndroidBridge();
                  try {
                    if (b && typeof b.openNotificationSettings === "function") b.openNotificationSettings();
                  } catch {
                    /* ignore */
                  }
                }}
              >
                Open notification settings
              </button>
            </div>
          ) : null}
          {useAndroidFolders && autoEnabled && exactAlarmAllowed === false ? (
            <div className="empty-state" style={{ marginBottom: 8, padding: 12, textAlign: "left" }}>
              <p style={{ marginTop: 0 }}>Exact alarm permission is off. Using <strong>alarm-clock mode</strong> so scheduled backups still fire on time (shows an alarm icon). Grant Exact Alarm if you prefer no status bar icon.</p>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => {
                  const b = getAndroidBridge();
                  try {
                    if (b && typeof b.openExactAlarmSettings === "function") b.openExactAlarmSettings();
                  } catch {
                    /* ignore */
                  }
                }}
              >
                Allow exact timing
              </button>
            </div>
          ) : null}
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => ((useAndroidFolders || supportsFsAccess) ? void runBackupAll(false) : void runPicked(pickedFiles))}
              disabled={
                busy ||
                (useAndroidFolders || supportsFsAccess
                  ? !hasAnyFolder || !hasGrantedAny || missingFolderChat || (mode === "bot" ? !botConnected : !accountConnected)
                  : pickedFiles.length === 0 || (mode === "bot" ? !botConnected || !botChat : !accountConnected || !backupChatId))}
            >
              {busy ? <Spinner small /> : null} Trigger backup now
            </button>
            {useAndroidFolders ? (
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => {
                  const b = getAndroidBridge();
                  try {
                    if (b && typeof b.testScheduledBackupNow === "function") {
                      b.testScheduledBackupNow();
                      setMessage("Started background scheduled-backup test.");
                      window.setTimeout(refreshScheduleDebug, 800);
                    }
                  } catch {
                    /* ignore */
                  }
                }}
                disabled={busy}
              >
                Test background run
              </button>
            ) : null}
          </div>
        </section>
      </main>
    </div>
  );
}
