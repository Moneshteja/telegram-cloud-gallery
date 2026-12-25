#!/usr/bin/env python3
"""One-time source fix: preview frames for videos with no thumbnail, and show
the file name in the tile when a video preview cannot be made."""
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def write_if_changed(path: Path, text: str) -> bool:
    if path.read_text(encoding="utf-8") == text:
        return False
    path.write_text(text, encoding="utf-8")
    return True


def patch(text: str, marker: str, old: str, new: str, label: str) -> tuple[str, bool]:
    if marker in text:
        return text, False
    if old not in text:
        raise SystemExit(f"Patch target not found: {label}")
    return text.replace(old, new, 1), True


# 1. account.ts: build a preview from the video when Telegram has no thumbnail.
account_path = ROOT / "web/src/account.ts"
account = account_path.read_text(encoding="utf-8")

HELPER = """const VIDEO_PREVIEW_MAX = 480;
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
"""

if "function captureVideoFrame" not in account:
    anchor = "\nlet indexStatus: IndexStatus ="
    if anchor not in account:
        raise SystemExit("Patch target not found: account indexStatus anchor")
    account = account.replace(anchor, "\n" + HELPER + anchor, 1)

BOT_OLD = """          const row = await getByKey<any>("media", `${accountId}:${rawChat}:${item.messageId}`);
          if (!row?.thumbFileId) return null;
          const blob = await localBot.downloadFileById(String(accountId).slice(4), String(row.thumbFileId));
          const url = URL.createObjectURL(blob);
"""
BOT_NEW = """          const row = await getByKey<any>("media", `${accountId}:${rawChat}:${item.messageId}`);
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
"""
account, _ = patch(account, "if (row?.thumbFileId) {", BOT_OLD, BOT_NEW, "account bot thumb fallback")

REAL_OLD = """      const c = await ensureClient(acc);
      const chosen = pickThumbSize(msg);
      if (!chosen) return null;
      await acquireThumbSlot();
      let buf: any;
      try {
        buf = await c.downloadMedia(msg, { thumb: chosen });
      } finally {
        releaseThumbSlot();
      }
      if (!buf || (buf as any).length === 0) return null;
      const blob = new Blob([buf as any], { type: "image/jpeg" });
      const url = URL.createObjectURL(blob);
"""
REAL_NEW = """      const c = await ensureClient(acc);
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
"""
account, _ = patch(account, "if (buf && (buf as any).length > 0) blob", REAL_OLD, REAL_NEW, "account real thumb fallback")
write_if_changed(account_path, account)

# 2. Gallery.tsx: show the file name in a video tile when no preview is available.
gallery_path = ROOT / "web/src/components/Gallery.tsx"
gallery = gallery_path.read_text(encoding="utf-8")

GALLERY_OLD_1 = """  return (
    <button
      ref={ref}
      type="button"
      className="tile"
      onClick={onOpen}
      title={item.caption || undefined}
      aria-label={item.kind === "video" ? "Open video" : "Open photo"}
    >
      {failed ? (
        <span className="tile-fallback">
          {item.kind === "video" ? (
            <VideoIcon width={28} height={28} />
          ) : item.kind === "audio" ? (
"""
GALLERY_NEW_1 = """  const fallbackName = item.kind === "video" ? (item.fileName || item.caption || "Video") : "";

  return (
    <button
      ref={ref}
      type="button"
      className="tile"
      onClick={onOpen}
      title={item.caption || item.fileName || undefined}
      aria-label={item.kind === "video" ? "Open video" : "Open photo"}
    >
      {failed ? (
        <span className={fallbackName ? "tile-fallback tile-fallback-named" : "tile-fallback"}>
          {item.kind === "video" ? (
            <VideoIcon width={28} height={28} />
          ) : item.kind === "audio" ? (
"""
gallery, _ = patch(gallery, "const fallbackName =", GALLERY_OLD_1, GALLERY_NEW_1, "gallery tile open")

GALLERY_OLD_2 = """          ) : (
            <FileIcon width={28} height={28} />
          )}
        </span>
      ) : src ? (
"""
GALLERY_NEW_2 = """          ) : (
            <FileIcon width={28} height={28} />
          )}
          {fallbackName ? <span className="tile-fallback-name">{fallbackName}</span> : null}
        </span>
      ) : src ? (
"""
gallery, _ = patch(gallery, '{fallbackName ? <span className="tile-fallback-name">', GALLERY_OLD_2, GALLERY_NEW_2, "gallery tile fallback name")
write_if_changed(gallery_path, gallery)

# 3. web.css: styles for the file name inside a video tile.
css_path = ROOT / "web/src/web.css"
css = css_path.read_text(encoding="utf-8")
CSS_OLD = """.tile img {
  background: #eceef2;
}
"""
CSS_NEW = """.tile img {
  background: #eceef2;
}

/* Video tiles with no preview show the file name in place of the image. */
.tile-fallback-named {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 8px 30px;
  text-align: center;
}

.tile-fallback-name {
  color: #475467;
  font-size: 11.5px;
  font-weight: 600;
  line-height: 1.3;
  max-width: 100%;
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
  overflow-wrap: anywhere;
}
"""
css, _ = patch(css, ".tile-fallback-named", CSS_OLD, CSS_NEW, "web.css tile fallback")
write_if_changed(css_path, css)
