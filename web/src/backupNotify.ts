// Real OS-level notifications for mobile Chrome (and desktop browsers) via Service Worker.
// On Android Chrome, new Notification() throws TypeError — system tray notifications
// MUST be shown via ServiceWorkerRegistration.showNotification().

const TAG = "cg-backup-progress";
let lastNotifyAt = 0;
let lastNotifyPct = -1;

export function isWebNotifySupported(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof Notification !== "undefined" &&
    "serviceWorker" in navigator &&
    Boolean(window.isSecureContext)
  );
}

export function getWebNotifyPermission(): NotificationPermission | "unsupported" {
  if (!isWebNotifySupported()) return "unsupported";
  try {
    return Notification.permission;
  } catch {
    return "unsupported";
  }
}

export async function requestWebNotifyPermission(): Promise<NotificationPermission | "unsupported"> {
  if (!isWebNotifySupported()) return "unsupported";
  try {
    const res = await Notification.requestPermission();
    if (res === "granted") {
      await getSwRegistration();
    }
    return res;
  } catch {
    return getWebNotifyPermission();
  }
}

async function getSwRegistration(): Promise<ServiceWorkerRegistration | null> {
  if (!isWebNotifySupported()) return null;
  try {
    const existing = await navigator.serviceWorker.getRegistration("./");
    if (existing) return existing;
    return await navigator.serviceWorker.register("./sw.js", { scope: "./", updateViaCache: "none" });
  } catch {
    return null;
  }
}

function sizeText(bytes: number): string {
  const b = Math.max(0, Number(bytes) || 0);
  if (b >= 1024 * 1024 * 1024) return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  const mb = b / (1024 * 1024);
  return `${mb >= 100 ? Math.round(mb) : mb.toFixed(1)} MB`;
}

async function showSwNotification(title: string, options: NotificationOptions): Promise<void> {
  if (getWebNotifyPermission() !== "granted") return;
  const reg = await getSwRegistration();
  if (!reg) return;
  const opts: NotificationOptions & { renotify?: boolean } = {
    icon: "./favicon.svg",
    badge: "./favicon.svg",
    tag: TAG,
    data: { url: "./?view=backup" },
    ...options,
  };
  try {
    await reg.showNotification(title, opts);
  } catch {
    /* ignore notification errors on unsupported contexts */
  }
}

export function showBackupProgressNotification(
  doneFiles: number,
  totalFiles: number,
  fileName: string,
  loadedBytes: number,
  totalBytes: number,
  force = false,
): void {
  if (getWebNotifyPermission() !== "granted") return;
  const safeTotal = Math.max(1, Number(totalBytes) || 0);
  const safeLoaded = Math.max(0, Math.min(Number(loadedBytes) || 0, safeTotal));
  const pct = Math.round((safeLoaded / safeTotal) * 100);
  const now = Date.now();
  if (!force && now - lastNotifyAt < 2500 && Math.abs(pct - lastNotifyPct) < 5) return;
  lastNotifyAt = now;
  lastNotifyPct = pct;
  const fileIndex = totalFiles > 0 ? Math.min(totalFiles, doneFiles + 1) : 1;
  const title = `Backing up (${fileIndex}/${Math.max(1, totalFiles)}) · ${pct}%`;
  const body = totalBytes > 0
    ? `${fileName}\n${sizeText(safeLoaded)} / ${sizeText(totalBytes)}`
    : fileName;
  void showSwNotification(title, {
    body,
    silent: true,
    renotify: false,
    requireInteraction: false,
  } as NotificationOptions);
}

export function showBackupResultNotification(okCount: number, failCount: number, details?: string): void {
  lastNotifyAt = 0;
  lastNotifyPct = -1;
  if (getWebNotifyPermission() !== "granted") return;
  const title = failCount === 0 ? "Backup complete" : "Backup finished with errors";
  let body = `${okCount} sent, ${failCount} failed.`;
  if (details) body += ` ${details}`;
  void showSwNotification(title, {
    body,
    silent: false,
    renotify: true,
    requireInteraction: false,
  } as NotificationOptions);
}

export function clearBackupNotifications(): void {
  lastNotifyAt = 0;
  lastNotifyPct = -1;
  if (!isWebNotifySupported()) return;
  getSwRegistration()
    .then(async (reg) => {
      if (!reg || typeof reg.getNotifications !== "function") return;
      for (const n of await reg.getNotifications({ tag: TAG })) {
        try { n.close(); } catch { /* ignore */ }
      }
    })
    .catch(() => { /* ignore */ });
}
