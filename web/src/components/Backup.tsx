"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Spinner from "../../../components/Spinner";
import { backend } from "../backend";
import { sendBackupFile } from "../account";
import * as localBot from "../localBot";
import { isBackupDue, localDayKey } from "../backupSchedule";
import type { ChatInfo, StatusResponse } from "../types";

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

type AndroidFolder = { id: string; name: string };
type AndroidFile = { docId: string; name: string; relPath: string; size: number; mtime: number; mime: string };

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

  const [progress, setProgress] = useState<{ done: number; total: number; current: string } | null>(null);
  const [results, setResults] = useState<UploadResult[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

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
  // Set when the page is opened from the daily backup reminder notification.
  // The app opens ?view=backup on a reminder tap (older app builds) and may add autostart=1.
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
  }, [autoEnabled, autoTime]);

  const refreshNotifPermission = useCallback(() => {
    const b = getAndroidBridge();
    if (!b || typeof b.getNotificationPermission !== "function") {
      setNotifPermission("");
      return;
    }
    try {
      setNotifPermission(String(b.getNotificationPermission()));
    } catch {
      setNotifPermission("");
    }
  }, []);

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
    if (!b) return;
    try {
      const arr = JSON.parse(b.listBackupFolders() || "[]");
      setAndroidFolders(
        Array.isArray(arr)
          ? arr.filter((f: any) => f && typeof f.id === "string").map((f: any) => ({ id: f.id, name: String(f.name || "Folder") }))
          : [],
      );
    } catch {
      setAndroidFolders([]);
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
    return () => {
      try {
        delete (window as any).__cgFolderPicked;
      } catch {
        (window as any).__cgFolderPicked = null;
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

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const perms = await Promise.all(
        folderHandles.map(async (h) => {
          try {
            const p = await h.queryPermission({ mode: "readwrite" });
            return p || "prompt";
          } catch {
            return "prompt";
          }
        }),
      );
      if (!cancelled) setPermissions(perms);
    })();
    return () => {
      cancelled = true;
    };
  }, [folderHandles]);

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
      const handle = await (window as any).showDirectoryPicker({ mode: "readwrite" });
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
      const perm = await handle.requestPermission({ mode: "readwrite" });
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
    const newList = folderHandles.filter((_, i) => i !== index);
    await saveFolderHandles(newList);
    setFolderHandles(newList);
    setMessage("Folder removed.");
  }

  async function removeAllFolders() {
    await clearFolderHandles();
    setFolderHandles([]);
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
    setMessage("All folders removed.");
  }

  async function readAndroidFile(b: any, folderId: string, entry: AndroidFile): Promise<File> {
    const started = b.beginBackupRead(folderId, entry.docId);
    if (typeof started !== "string" || started.indexOf("ERR:") === 0) {
      throw new Error(typeof started === "string" && started.indexOf("ERR:") === 0 ? started.slice(4) : "Could not open the file.");
    }
    const readId = started;
    const parts: BlobPart[] = [];
    try {
      for (;;) {
        const b64 = b.readBackupChunk(readId, 512 * 1024);
        if (typeof b64 !== "string") throw new Error("Could not read the file.");
        if (b64.indexOf("ERR:") === 0) throw new Error(b64.slice(4));
        if (!b64) break;
        const bin = atob(b64);
        const u8 = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i += 1) u8[i] = bin.charCodeAt(i);
        parts.push(u8);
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

  // Upload
  async function uploadOne(file: File): Promise<{ ok: boolean; error: string }> {
    if (mode === "bot") {
      if (!botStatus?.chat) return { ok: false, error: "Choose a backup chat first." };
      const saved = localBot.loadBackupBot();
      if (!saved) return { ok: false, error: "Connect a bot first." };
      try {
        return await localBot.sendBackupFile(saved.token, botStatus.chat.id, file, file.name);
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : "Upload failed." };
      }
    }
    // account mode
    if (!backupChatId) return { ok: false, error: "Choose a backup chat first." };
    try {
      await sendBackupFile(backupChatId, file, activeAccountId);
      return { ok: true, error: "" };
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Upload failed.";
      if (/can'?t write in this chat/i.test(msg) || /CHAT_WRITE_FORBIDDEN/i.test(msg) || /PEER_ID_INVALID/i.test(msg)) {
        return { ok: false, error: "Cannot write to this chat. Pick a chat you can send to (Saved Messages or a group you can post in)." };
      }
      return { ok: false, error: msg };
    }
  }

  async function runAndroidBackup(auto = false): Promise<boolean> {
    const b = getAndroidBridge();
    if (!b) return true;
    if (!androidFolders.length) return true;
    if (mode === "bot" && !botStatus?.chat) return true;
    if (mode === "account" && !backupChatId) return true;

    setBusy(true);
    setError(null);
    setMessage(null);
    setResults([]);
    try {
      const sent = loadSent();
      const entries: { folderId: string; file: AndroidFile; sig: string }[] = [];
      let totalFound = 0;
      for (const folder of androidFolders) {
        let list: AndroidFile[] = [];
        try {
          const parsed = JSON.parse(b.listBackupFolderFiles(folder.id) || "[]");
          if (Array.isArray(parsed)) list = parsed;
        } catch {
          list = [];
        }
        for (const item of list) {
          if (!item || typeof item.docId !== "string") continue;
          totalFound += 1;
          const sig = `android:${folder.id}:${item.relPath || item.name}|${item.size}|${item.mtime}`;
          if (!sent.has(sig)) entries.push({ folderId: folder.id, file: item, sig });
        }
      }
      if (!totalFound) {
        setMessage("No files found in the selected folders.");
        return true;
      }
      if (!entries.length) {
        setMessage("No new files to back up. Everything was already sent.");
        return true;
      }
      const deleteAfter = deleteAfterBackup();
      const out: UploadResult[] = [];
      setProgress({ done: 0, total: entries.length, current: entries[0].file.name });
      if (b && typeof b.showBackupProgress === "function") b.showBackupProgress(0, entries.length, entries[0].file.name);

      for (let i = 0; i < entries.length; i += 1) {
        const item = entries[i];
        setProgress({ done: i, total: entries.length, current: item.file.name });
        if (b && typeof b.showBackupProgress === "function") b.showBackupProgress(i, entries.length, item.file.name);
        let ok = false;
        let err = "";
        try {
          const file = await readAndroidFile(b, item.folderId, item.file);
          const res = await uploadOne(file);
          ok = res.ok;
          err = res.error;
        } catch (e) {
          ok = false;
          err = e instanceof Error ? e.message : "Could not read the file.";
        }
        if (ok) {
          sent.add(item.sig);
          saveSent(sent);
          if (deleteAfter) {
            try {
              b.deleteBackupFile(item.folderId, item.file.docId);
            } catch {
              /* deletion not supported or already gone */
            }
          }
        }
        out.push({ name: item.file.name, ok, error: ok ? "" : err });
      }

      setProgress({ done: entries.length, total: entries.length, current: "" });
      setResults(out);
      const failed = out.filter((r) => !r.ok).length;
      const _b = (typeof window !== "undefined" ? (window as any).AndroidGallery : null);
      if (_b && typeof _b.showBackupResult === "function") {
        const failedNames = out.filter((r) => !r.ok).map((r) => r.name + ": " + r.error).join("; ");
        _b.showBackupResult(out.length - failed, failed, failedNames);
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
      setBusy(false);
    }
  }

  async function runBackupAll(auto = false): Promise<boolean> {
    if (useAndroidFolders) return runAndroidBackup(auto);
    if (!folderHandles.length) return true;
    if (mode === "bot" && !botStatus?.chat) return true;
    if (mode === "account" && !backupChatId) return true;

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
        for (let i = 0; i < folderHandles.length; i += 1) {
          const handle = folderHandles[i];
          let perm = "prompt";
          try {
            perm = await handle.queryPermission({ mode: "readwrite" });
          } catch {
            perm = "prompt";
          }
          if (perm !== "granted") {
            try {
              perm = await handle.requestPermission({ mode: "readwrite" });
            } catch {
              perm = "prompt";
            }
          }
          nextPerms[i] = perm || "prompt";
        }
        setPermissions(nextPerms);
        effectivePerms = nextPerms;
      } else {
        effectivePerms = await Promise.all(
          folderHandles.map(async (h, i) => {
            try { return permissions[i] || (await h.queryPermission({ mode: "readwrite" })); }
            catch { return "prompt"; }
          }),
        );
      }
      const sent = loadSent();
      const allEntries: FileEntry[] = [];
      for (let i = 0; i < folderHandles.length; i += 1) {
        const handle = folderHandles[i];
        if ((effectivePerms[i] || "prompt") !== "granted") continue;
        allEntries.push(...(await collectFiles(handle)));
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
      setProgress({ done: 0, total: entries.length, current: entries[0].file.name });

      for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i];
        setProgress({ done: i, total: entries.length, current: entry.file.name });
        const { ok, error: err } = await uploadOne(entry.file);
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

      setProgress({ done: entries.length, total: entries.length, current: "" });
      setResults(out);
      const failed = out.filter((r) => !r.ok).length;
      const _b = (typeof window !== "undefined" ? (window as any).AndroidGallery : null);
      if (_b && typeof _b.showBackupResult === "function") {
        const failedNames = out.filter((r) => !r.ok).map((r) => r.name + ": " + r.error).join("; ");
        _b.showBackupResult(out.length - failed, failed, failedNames);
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
    const okToSend = window.confirm(`Send ${toSend.length} new files? Files cannot be deleted automatically in this browser.`);
    if (!okToSend) {
      setMessage("Backup cancelled.");
      return true;
    }
    setBusy(true);
    setError(null);
    setMessage(null);
    setResults([]);
    const out: UploadResult[] = [];
    setProgress({ done: 0, total: toSend.length, current: toSend[0].name });
    for (let i = 0; i < toSend.length; i += 1) {
      const file = toSend[i];
      setProgress({ done: i, total: toSend.length, current: file.name });
      const { ok, error: err } = await uploadOne(file);
      if (ok) {
        sent.add(fileSignature(file));
        saveSent(sent);
      }
      out.push({ name: file.name, ok, error: ok ? "" : err });
    }
    setProgress({ done: toSend.length, total: toSend.length, current: "" });
    setResults(out);
    const failed = out.filter((r) => !r.ok).length;
    setMessage(
      failed
        ? `${out.length - failed} of ${out.length} files sent. ${failed} failed.`
        : `All ${out.length} files sent.`,
    );
    setBusy(false);
    return failed === 0;
  }

  const botConnected = !!botStatus?.connected;
  const botChat = botStatus?.chat || savedBotChat;
  const accountConnected = !!accountStatus?.connected;
  const hasGrantedFolder = folderHandles.length > 0 && folderHandles.some((_, i) => permissions[i] === "granted");
  const hasAnyFolder = useAndroidFolders ? androidFolders.length > 0 : folderHandles.length > 0;
  const hasGrantedAny = useAndroidFolders ? androidFolders.length > 0 : hasGrantedFolder;

  const autoReady =
    mode === "bot"
      ? botConnected && !!botChat
      : accountConnected && !!backupChatId;

  useEffect(() => {
    if (!autoEnabled) {
      return;
    }
    if (autoStartPending) {
      return;
    }
    if (useAndroidFolders ? !androidFolders.length : !folderHandles.length || !supportsFsAccess) {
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
      if (!isBackupDue(now, autoTime, lastRun, lastAttempt)) { notifyAndroidBackupIdle(); return; }
      const allGrantedNow = useAndroidFolders
        ? androidFolders.length > 0
        : folderHandles.length > 0 && folderHandles.length === permissions.length && permissions.every((p) => p === "granted");
      if (!allGrantedNow) { notifyAndroidBackupIdle(); return; }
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
    const onVisible = () => {
      if (document.visibilityState === "visible") void check();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [autoEnabled, autoTime, autoStartPending, folderHandles, permissions, androidFolders, useAndroidFolders, supportsFsAccess, autoReady, mode, botStatus, savedBotChat, backupChatId, activeAccountId]);

  // Tapping the daily reminder opens the page with ?view=backup&autostart=1.
  // Run today's backup as soon as the page and its data are ready.
  useEffect(() => {
    if (!autoStartPending || autoStartRanRef.current) return;
    if (useAndroidFolders && !getAndroidBridge()) return;
    if (busy) return;
    if (useAndroidFolders ? !androidFolders.length : !folderHandles.length) return;
    if (!autoReady) return;
    if (mode === "bot" && !botStatus?.chat) return;
    if (mode === "account" && !backupChatId) return;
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
    // A tap always retries today's backup, even if an earlier automatic try failed.
    // If today's backup already finished, do nothing.
    try {
      if (localStorage.getItem("backup_last_run") === today) return;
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
    })();
  }, [autoStartPending, busy, androidFolders, folderHandles, autoReady, mode, botStatus, backupChatId]);

  if (botLoading || accountLoading) {
    return (
      <div className="center-screen">
        <Spinner />
      </div>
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

      <main className="content">
        {error ? <div className="error-box">{error}</div> : null}
        {message ? <div className="empty-state" style={{ padding: 12 }}>{message}</div> : null}
        {mode === "bot" && botStatus?.stale ? <div className="error-box">The saved bot token could not be read. Connect the bot again.</div> : null}

        <section className="card" style={{ margin: 16, padding: 16 }}>
          <h3>Backup mode</h3>
          <label style={{ display: "block", marginBottom: 4 }}>
            <input type="radio" name="backup-mode" checked={mode === "bot"} onChange={() => setMode("bot")} /> Bot (each file up to 50 MB; bot must be admin in the chat)
          </label>
          <label style={{ display: "block" }}>
            <input type="radio" name="backup-mode" checked={mode === "account"} onChange={() => setMode("account")} /> Account (files up to about 2 GB; your account must be able to post in the chat)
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
                          <button type="button" className="btn btn-secondary" onClick={() => { setActiveAccountId(a.id); try { localStorage.setItem("backup_account_id", a.id); } catch {} setBackupChatId(null); setBackupChatTitle(null); localStorage.removeItem("backup_chat_id"); localStorage.removeItem("backup_chat_title"); setMessage("Account switched. Select a backup chat."); }}>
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
            {mode === "bot" ? " Each file must be 50 MB or smaller." : " Large files up to about 2 GB are supported."}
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
                      <strong>{f.name}</strong>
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
                    !androidFolders.length ||
                    (mode === "bot" ? !botConnected || !botChat : !accountConnected || !backupChatId)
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
                      <strong>{h.name}</strong> — permission: {permissions[i] || "checking"}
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

              <div style={{ display: "flex", gap: 8, marginTop: 12, flexWrap: "wrap" }}>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => void runBackupAll(false)}
                  disabled={
                    busy ||
                    !folderHandles.length ||
                    !hasGrantedFolder ||
                    (mode === "bot" ? !botConnected || !botChat : !accountConnected || !backupChatId)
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
            </>
          ) : (
            <>
              <p>This browser does not support folder access or deleting files. You can still select files; they will be sent but not deleted.</p>
              <input
                type="file"
                multiple
                // @ts-ignore
                webkitdirectory=""
                // @ts-ignore
                directory=""
                onChange={(e) => setPickedFiles(Array.from(e.target.files || []))}
                style={{ marginBottom: 8 }}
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
              <button type="button" className="btn btn-secondary" style={{ marginLeft: 8 }} onClick={() => { localStorage.removeItem("backup_sent"); setMessage("Sent list cleared. Files can be backed up again."); }} disabled={busy}>
                Clear sent list
              </button>
            </>
          )}

          {!busy && (
            mode === "bot"
              ? (!botConnected || !botChat || !hasAnyFolder || !hasGrantedAny)
              : (!accountConnected || !backupChatId || !hasAnyFolder || !hasGrantedAny)
          ) ? (
            <p style={{ marginTop: 8, fontSize: 12, color: "#b91c1c" }}>
              {mode === "bot"
                ? !botConnected
                  ? "Connect the bot first."
                  : !botChat
                    ? "Save a backup chat first."
                    : !hasAnyFolder
                      ? "Add at least one folder to enable backup."
                      : "Grant access to at least one folder to enable backup."
                : !accountConnected
                  ? "Connect your Telegram account on the Gallery page first."
                  : !backupChatId
                    ? "Select a backup chat above to enable backup."
                    : !hasAnyFolder
                      ? "Add at least one folder to enable backup."
                      : "Grant access to at least one folder to enable backup."}
            </p>
          ) : null}

          {progress ? (
            <p style={{ marginTop: 8 }}>
              {progress.done}/{progress.total} {progress.current ? `· ${progress.current}` : ""}
            </p>
          ) : null}

          {results.length ? (
            <ul style={{ marginTop: 8, paddingLeft: 18 }}>
              {results.map((r, i) => (
                <li key={i} style={{ color: r.ok ? "inherit" : "#b91c1c" }}>
                  {r.name}: {r.ok ? "sent" : r.error}
                </li>
              ))}
            </ul>
          ) : null}
        </section>

        <section className="card" style={{ margin: 16, padding: 16 }}>
          <h3>Daily schedule</h3>
          {useAndroidFolders ? (
            <>
              <p>At the chosen time, the app sends a notification: backup is pending. Tap the notification to open this page. The backup for that day then starts by itself.</p>
              <p>The time uses this phone's local clock. The backup does not start by itself when the app is closed. The notification still comes. The backup starts when you tap the notification. The notification can be a few minutes late.</p>
              <p>Open this page once after you install the app or restart the phone, so the reminder is scheduled again.</p>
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
            <input type="time" value={autoTime} onChange={(e) => setAutoTime(e.target.value)} style={{ marginLeft: 8 }} />
          </label>
          <p style={{ fontSize: 12, color: "#666" }}>Last auto-backup: {lastAutoRun || "never"}</p>
          {useAndroidFolders && autoEnabled && notifPermission === "denied" ? (
            <div className="error-box" style={{ marginBottom: 8 }}>
              <p style={{ marginTop: 0 }}>Notifications are off for this app. The daily reminder cannot show until you allow notifications.</p>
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
          <button
            type="button"
            className="btn btn-primary"
                        onClick={() => ((useAndroidFolders || supportsFsAccess) ? void runBackupAll(false) : void runPicked(pickedFiles))}
            disabled={
              busy ||
              (useAndroidFolders || supportsFsAccess
                ? !hasAnyFolder || !hasGrantedAny || (mode === "bot" ? !botConnected || !botChat : !accountConnected || !backupChatId)
                : pickedFiles.length === 0 || (mode === "bot" ? !botConnected || !botChat : !accountConnected || !backupChatId))}
          >
            {busy ? <Spinner small /> : null} Trigger backup now
          </button>
        </section>
      </main>
    </div>
  );
}
