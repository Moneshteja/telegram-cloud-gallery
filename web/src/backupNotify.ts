// Real OS-level notifications for mobile Chrome (and desktop browsers) via Service Worker.
// On Android Chrome:
// 1. new Notification() throws TypeError — notifications MUST use ServiceWorkerRegistration.showNotification().
// 2. The Service Worker MUST be active (wait for navigator.serviceWorker.ready, not just register()).
// 3. PNG icons/badges are far more reliable than SVG on Android status bars.

const TAG = "cg-backup-progress";
let lastNotifyAt = 0;
let lastNotifyPct = -1;
let runStarted = false;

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
      await getActiveSwRegistration();
    }
    return res;
  } catch {
    return getWebNotifyPermission();
  }
}

function absoluteAsset(rel: string): string {
  try {
    return new URL(rel, window.location.href).href;
  } catch {
    return rel;
  }
}

async function getActiveSwRegistration(timeoutMs = 8000): Promise<ServiceWorkerRegistration | null> {
  if (!isWebNotifySupported()) return null;
  try {
    // Ensure our service worker is registered under this app's scope.
    let reg = await navigator.serviceWorker.getRegistration("./");
    if (!reg) {
      reg = await navigator.serviceWorker.register("./sw.js", { scope: "./", updateViaCache: "none" });
    }
    if (reg.active) return reg;
    // Wait until a service worker is actually active; showNotification throws otherwise.
    const ready = await Promise.race([
      navigator.serviceWorker.ready,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), timeoutMs)),
    ]);
    if (ready && ready.active) return ready;
    return reg.active ? reg : null;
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

async function showSwNotification(
  title: string,
  options: NotificationOptions,
): Promise<{ ok: boolean; error: string }> {
  if (getWebNotifyPermission() !== "granted") {
    return { ok: false, error: "Notification permission is not granted." };
  }
  const reg = await getActiveSwRegistration();
  if (!reg || !reg.active) {
    return { ok: false, error: "Service worker is not active yet. Reload the page once and try again." };
  }
  const opts: NotificationOptions & { renotify?: boolean } = {
    icon: absoluteAsset("./icon-192.png"),
    badge: absoluteAsset("./badge-96.png"),
    tag: TAG,
    data: { url: "./?view=backup" },
    ...options,
  };
  try {
    await reg.showNotification(title, opts);
    return { ok: true, error: "" };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "Could not show notification." };
  }
}

export async function showTestNotification(): Promise<{ ok: boolean; error: string }> {
  return showSwNotification("Telegram Cloud Gallery", {
    body: "Phone notifications are working. Backup progress will appear here.",
    silent: false,
    renotify: true,
    requireInteraction: false,
  } as NotificationOptions);
}

export function showReminderNotification(message: string): void {
  if (getWebNotifyPermission() !== "granted") return;
  void showSwNotification("Daily backup is ready", {
    body: message,
    silent: false,
    renotify: true,
    requireInteraction: false,
  } as NotificationOptions);
}

export function resetProgressNotification(): void {
  lastNotifyAt = 0;
  lastNotifyPct = -1;
  runStarted = false;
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
  const isFirst = !runStarted;
  if (!isFirst && !force && now - lastNotifyAt < 2500 && Math.abs(pct - lastNotifyPct) < 5) return;
  lastNotifyAt = now;
  lastNotifyPct = pct;
  runStarted = true;
  const fileIndex = totalFiles > 0 ? Math.min(totalFiles, doneFiles + 1) : 1;
  const title = `Backing up (${fileIndex}/${Math.max(1, totalFiles)}) · ${pct}%`;
  const body = totalBytes > 0
    ? `${fileName}\n${sizeText(safeLoaded)} / ${sizeText(totalBytes)}`
    : fileName;
  void showSwNotification(title, {
    body,
    // First alert of a run is non-silent so Android displays it visibly (not collapsed under Silent).
    silent: !isFirst,
    renotify: isFirst,
    requireInteraction: false,
  } as NotificationOptions);
}

export function showBackupResultNotification(okCount: number, failCount: number, details?: string): void {
  lastNotifyAt = 0;
  lastNotifyPct = -1;
  runStarted = false;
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
  runStarted = false;
  if (!isWebNotifySupported()) return;
  getActiveSwRegistration()
    .then(async (reg) => {
      if (!reg || typeof reg.getNotifications !== "function") return;
      for (const n of await reg.getNotifications({ tag: TAG })) {
        try { n.close(); } catch { /* ignore */ }
      }
    })
    .catch(() => { /* ignore */ });
}
