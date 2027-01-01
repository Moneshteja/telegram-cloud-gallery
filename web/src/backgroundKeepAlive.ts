// Opt-in Android Chrome background keep-alive using a silent looping in-memory WAV
// plus MediaSession metadata. On Android Chrome, an active media session promotes the
// tab to a Foreground Media Service, helping keep uploads alive when switching apps
// and displaying live backup progress on the lock screen & notification shade.

let audioEl: HTMLAudioElement | null = null;
let audioUrl: string | null = null;

function buildSilentWavUrl(): string {
  // 1 second of 8 kHz, 8-bit mono silence (PCM unsigned 128 = 0 amplitude).
  const sampleRate = 8000;
  const numSamples = sampleRate;
  const buf = new ArrayBuffer(44 + numSamples);
  const view = new DataView(buf);
  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i += 1) view.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + numSamples, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate, true); // byte rate
  view.setUint16(32, 1, true); // block align
  view.setUint16(34, 8, true); // bits per sample
  writeStr(36, "data");
  view.setUint32(40, numSamples, true);
  new Uint8Array(buf, 44).fill(128);
  return URL.createObjectURL(new Blob([buf], { type: "audio/wav" }));
}

function sizeText(bytes: number): string {
  const b = Math.max(0, Number(bytes) || 0);
  if (b >= 1024 * 1024 * 1024) return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  const mb = b / (1024 * 1024);
  return `${mb >= 100 ? Math.round(mb) : mb.toFixed(1)} MB`;
}

export function startBackgroundKeepAlive(title = "Backing up to Telegram"): void {
  if (typeof window === "undefined" || typeof Audio === "undefined") return;
  try {
    if (!audioEl) {
      audioUrl = buildSilentWavUrl();
      audioEl = new Audio(audioUrl);
      audioEl.loop = true;
      audioEl.volume = 0.01;
      audioEl.setAttribute("playsinline", "");
    }
    const p = audioEl.play();
    if (p && typeof p.catch === "function") p.catch(() => { /* autoplay blocked until user gesture */ });
    updateBackgroundKeepAlive(title, "Keep this notification active while uploading");
  } catch {
    /* ignore */
  }
}

export function updateBackgroundKeepAlive(title: string, subtitle: string): void {
  if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return;
  try {
    const ms = navigator.mediaSession;
    if (typeof MediaMetadata !== "undefined") {
      let art = "./icon-192.png";
      try { art = new URL("./icon-192.png", window.location.href).href; } catch { /* ignore */ }
      ms.metadata = new MediaMetadata({
        title,
        artist: subtitle,
        album: "Telegram Cloud Gallery",
        artwork: [{ src: art, sizes: "192x192", type: "image/png" }],
      });
    }
    ms.playbackState = "playing";
  } catch {
    /* ignore */
  }
}

let lastMetaAt = 0;
let lastMetaPct = -1;

export function updateKeepAliveProgress(
  doneFiles: number,
  totalFiles: number,
  fileName: string,
  loaded: number,
  total: number,
): void {
  const safeTotal = Math.max(1, Number(total) || 0);
  const safeLoaded = Math.max(0, Math.min(Number(loaded) || 0, safeTotal));
  const pct = Math.round((safeLoaded / safeTotal) * 100);
  const now = Date.now();
  if (now - lastMetaAt < 2000 && Math.abs(pct - lastMetaPct) < 5) return;
  lastMetaAt = now;
  lastMetaPct = pct;
  const idx = totalFiles > 0 ? Math.min(totalFiles, doneFiles + 1) : 1;
  updateBackgroundKeepAlive(
    `Backing up (${idx}/${Math.max(1, totalFiles)}) · ${pct}%`,
    total > 0 ? `${fileName} (${sizeText(safeLoaded)} / ${sizeText(total)})` : fileName,
  );
}

export function stopBackgroundKeepAlive(): void {
  lastMetaAt = 0;
  lastMetaPct = -1;
  try {
    if (audioEl) {
      audioEl.pause();
      audioEl.src = "";
      audioEl = null;
    }
    if (audioUrl) {
      URL.revokeObjectURL(audioUrl);
      audioUrl = null;
    }
    if (typeof navigator !== "undefined" && "mediaSession" in navigator) {
      navigator.mediaSession.playbackState = "none";
      navigator.mediaSession.metadata = null;
    }
  } catch {
    /* ignore */
  }
}
