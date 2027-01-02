"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { PointerEvent } from "react";
import Spinner from "../../../components/Spinner";
import { ChevronLeftIcon, ChevronRightIcon, CloseIcon, DownloadIcon, FileIcon, PackageIcon } from "../../../components/icons";
import { formatDuration, formatFullDate, formatSize, formatTime } from "../../../lib/format";
import { setStreamPlaybackTime } from "../account";
import { backend } from "../backend";
import { loadVideoPosition, saveVideoPosition } from "../positions";
import {
  audioTitle,
  fmtAudioTime,
  openAudio,
  seekAudio,
  toggleAudioPlay,
  useAudioPlayerState,
} from "../audioPlayer";
import type { MediaItem } from "../types";

type Props = {
  items: MediaItem[];
  index: number;
  onClose: () => void;
  onNavigate: (nextIndex: number) => void;
  onNeedMore?: () => void;
};

const MAX_VOLUME = 4;
const MIN_BRIGHTNESS = 0.2;
const MAX_BRIGHTNESS = 1.5;
type OrientationLock = "auto" | "portrait" | "landscape";
const ORIENTATION_KEY = "vp_orientation_lock";
function readOrientationLock(): OrientationLock {
  try {
    const v = localStorage.getItem(ORIENTATION_KEY);
    if (v === "portrait" || v === "landscape") return v;
  } catch {
    /* ignore */
  }
  return "auto";
}
function positionKey(item: MediaItem): string {
  return `${item.accountId || ""}:${item.chatId || ""}:${item.messageId}`;
}
// Where each video was left is kept in this browser and synced to the sign-in account.
function loadPosition(item: MediaItem): number {
  return loadVideoPosition(positionKey(item), item.duration);
}
function fileNameOf(item: MediaItem): string {
  if (item.fileName) return item.fileName;
  if (item.kind === "photo") return `photo-${item.messageId}.jpg`;
  if (item.kind === "video") return `video-${item.messageId}.mp4`;
  if (item.kind === "audio") return `audio-${item.messageId}`;
  return `${item.kind}-${item.messageId}`;
}
function savePosition(item: MediaItem, seconds: number | null, flush = false): void {
  saveVideoPosition(positionKey(item), seconds, flush);
}

function AudioPanel({ item }: { item: MediaItem }) {
  const audio = useAudioPlayerState();
  const active =
    !!audio.item &&
    audio.item.messageId === item.messageId &&
    (audio.item.accountId || "") === (item.accountId || "") &&
    (audio.item.chatId || "") === (item.chatId || "");
  const playing = active && audio.playing;
  const currentTime = active ? audio.currentTime : 0;
  const duration = active && audio.duration > 0 ? audio.duration : Number(item.duration) || 0;
  const error = active ? audio.error : null;
  const blocked = active ? audio.blocked : false;
  const value = duration > 0 ? Math.min(currentTime, duration) : currentTime;
  let note = "Keeps playing when you close this window or switch apps.";
  if (error) note = error;
  else if (blocked) note = "Tap Play to start the audio.";
  return (
    <div className="audio-player">
      <div className="audio-player-badge" aria-hidden="true">♪</div>
      <div className="audio-player-title">{audioTitle(item)}</div>
      <input
        type="range"
        className="audio-player-seek"
        min={0}
        max={duration}
        step={0.1}
        value={value}
        onChange={(e) => seekAudio(Number(e.target.value))}
        disabled={!active}
        aria-label="Seek audio"
      />
      <div className="audio-player-times">
        <span>{fmtAudioTime(currentTime)}</span>
        <span>{fmtAudioTime(duration)}</span>
      </div>
      <div className="audio-player-row">
        <button type="button" className="audio-player-btn" onClick={() => seekAudio(currentTime - 10)} disabled={!active} title="Back 10 seconds">-10</button>
        <button type="button" className="audio-player-btn main" onClick={toggleAudioPlay} disabled={!active} title={playing ? "Pause" : "Play"}>{playing ? "Pause" : "Play"}</button>
        <button type="button" className="audio-player-btn" onClick={() => seekAudio(currentTime + 10)} disabled={!active} title="Forward 10 seconds">+10</button>
      </div>
      <p className="audio-player-note">{note}</p>
    </div>
  );
}

export default function Viewer({ items, index, onClose, onNavigate, onNeedMore }: Props) {
  const item = items[index];
  const [loaded, setLoaded] = useState(false);
  const [mediaError, setMediaError] = useState<string | null>(null);
  const [fileUrl, setFileUrl] = useState<string | null>(null);
  const [progress, setProgress] = useState<{ loaded: number; total: number | null } | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const volumeRef = useRef(1);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const gainNodeRef = useRef<GainNode | null>(null);
  const sourceNodeRef = useRef<MediaElementAudioSourceNode | null>(null);
  const gestureRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    startTime: number;
    mode: "pending" | "horizontal" | "vertical";
    zone: "brightness" | "volume";
    startVolume: number;
    startBrightness: number;
    rect: DOMRect;
  } | null>(null);
  const lockedTapRef = useRef<{ pointerId: number; startX: number; startY: number; startTime: number } | null>(null);
  const hudTimerRef = useRef<number | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const progressRef = useRef<HTMLDivElement | null>(null);
  const seekingRef = useRef<number | null>(null);
  const resumeTimeRef = useRef(0);
  const lastSavedRef = useRef(0);
  const hideTimerRef = useRef<number | null>(null);
  const lastTapRef = useRef(0);
  const singleTapTimerRef = useRef<number | null>(null);

  // Custom video player state.
  const [playing, setPlaying] = useState(false);
  const [muted, setMuted] = useState(false);
  const [volume, setVolume] = useState(1);
  const [brightness, setBrightness] = useState(1);
  const [rate, setRate] = useState(1);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [buffered, setBuffered] = useState(0);
  const [showControls, setShowControls] = useState(true);
  const showControlsRef = useRef(showControls);
  useEffect(() => { showControlsRef.current = showControls; }, [showControls]);
  const [zoom, setZoom] = useState(1);
  const [viewMode, setViewMode] = useState<"fit" | "fill" | "stretch" | "original" | "custom">("fit");
  const [loop, setLoop] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [pseudoFullscreen, setPseudoFullscreen] = useState(false);
  const [hud, setHud] = useState<string | null>(null);
  const [pip, setPip] = useState(false);
  const [audioTracks, setAudioTracks] = useState<{ id: string; label: string; language: string; enabled: boolean }[]>([]);
  const [nativeVideoSaving, setNativeVideoSaving] = useState(false);
  const [showAudioConfirm, setShowAudioConfirm] = useState(false);
  const [showTrackMenu, setShowTrackMenu] = useState(false);
  const [showSpeedMenu, setShowSpeedMenu] = useState(false);
  const [showViewMenu, setShowViewMenu] = useState(false);
  const [locked, setLocked] = useState(false);
  const [orientationLock, setOrientationLock] = useState<OrientationLock>(readOrientationLock);
  const [showRotateMenu, setShowRotateMenu] = useState(false);
  const nativeDownloadingRef = useRef(false);

  const go = useCallback(
    (delta: number) => {
      const next = index + delta;
      if (next >= 0 && next < items.length) onNavigate(next);
    },
    [index, items.length, onNavigate],
  );

  function fmtSec(s: number): string {
    if (!Number.isFinite(s) || s < 0) return "0:00";
    const m = Math.floor(s / 60);
    const sec = Math.floor(s % 60);
    const h = Math.floor(m / 60);
    if (h > 0) return `${h}:${String(m % 60).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
    return `${m}:${String(sec).padStart(2, "0")}`;
  }
  function revealControls() {
    setShowControls(true);
    if (hideTimerRef.current) window.clearTimeout(hideTimerRef.current);
    hideTimerRef.current = window.setTimeout(() => {
      const v = videoRef.current;
      if (v && !v.paused) setShowControls(false);
    }, 6000);
  }
  function toggleLock() {
    const next = !locked;
    setLocked(next);
    setShowTrackMenu(false);
    setShowSpeedMenu(false);
    setShowViewMenu(false);
    setShowRotateMenu(false);
    // Locking only makes the buttons inactive. The controls still slide away
    // after a while, like in a normal (unlocked) view.
    if (next) revealControls();
    else setShowControls(true);
  }
  function togglePlay() {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) void v.play(); else v.pause();
  }
  function skip(delta: number) {
    const v = videoRef.current;
    if (!v) return;
    const dur = v.duration || duration || 0;
    v.currentTime = Math.max(0, Math.min(dur, v.currentTime + delta));
  }
  function ensureAudioGain(): GainNode | null {
    if (gainNodeRef.current) return gainNodeRef.current;
    const v = videoRef.current;
    if (!v) return null;
    const AC = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AC) return null;
    try {
      const ctx = new AC();
      const source = ctx.createMediaElementSource(v);
      const gain = ctx.createGain();
      source.connect(gain);
      gain.connect(ctx.destination);
      audioCtxRef.current = ctx;
      sourceNodeRef.current = source;
      gainNodeRef.current = gain;
      return gain;
    } catch {
      return null;
    }
  }
  function setVolumeValue(vv: number) {
    const v = videoRef.current;
    if (!v) return;
    let target = Math.max(0, Math.min(MAX_VOLUME, vv));
    if (target > 1) {
      const gain = ensureAudioGain();
      if (gain) {
        const ctx = audioCtxRef.current;
        if (ctx && ctx.state === "suspended") void ctx.resume();
        v.volume = 1;
        gain.gain.value = target;
        volumeRef.current = target;
        setVolume(target);
        if (target > 0) { v.muted = false; setMuted(false); }
        return;
      }
      target = 1;
    }
    if (gainNodeRef.current) {
      v.volume = 1;
      gainNodeRef.current.gain.value = target;
    } else {
      v.volume = target;
    }
    volumeRef.current = target;
    setVolume(target);
    if (target > 0) { v.muted = false; setMuted(false); }
  }
  function setBrightnessValue(bb: number) {
    setBrightness(Math.max(MIN_BRIGHTNESS, Math.min(MAX_BRIGHTNESS, bb)));
  }
  function showHud(text: string) {
    setHud(text);
    if (hudTimerRef.current) window.clearTimeout(hudTimerRef.current);
    hudTimerRef.current = window.setTimeout(() => setHud(null), 900);
  }
  function toggleMute() {
    const v = videoRef.current;
    if (!v) return;
    v.muted = !v.muted;
    if (gainNodeRef.current) gainNodeRef.current.gain.value = v.muted ? 0 : volumeRef.current;
    setMuted(v.muted);
  }
  function setRateValue(r: number) {
    const v = videoRef.current;
    if (!v) return;
    v.playbackRate = r;
    setRate(r);
  }
  async function toggleFullscreen() {
    // Exit either fullscreen mode.
    if (pseudoFullscreen || document.fullscreenElement) {
      setPseudoFullscreen(false);
      if (document.fullscreenElement) {
        try { await document.exitFullscreen(); } catch { /* ignore */ }
      }
      return;
    }
    const c = containerRef.current;
    if (!c) return;
    // Prefer the real Fullscreen API: it hides the browser bar and follows
    // rotation on phones. Fall back to a fixed layer where it is unavailable.
    if (typeof c.requestFullscreen === "function") {
      try {
        await c.requestFullscreen();
        if (document.fullscreenElement === c) return;
      } catch { /* fall through to the fixed layer */ }
    }
    setPseudoFullscreen(true);
  }
  async function applyOrientationLock(mode: OrientationLock) {
    setOrientationLock(mode);
    setShowRotateMenu(false);
    try { localStorage.setItem(ORIENTATION_KEY, mode); } catch { /* ignore */ }
    const label = mode === "auto" ? "Auto rotation" : mode === "portrait" ? "Rotation locked: portrait" : "Rotation locked: landscape";
    const bridge = (window as any).AndroidGallery;
    if (bridge && typeof bridge.setScreenOrientation === "function") {
      try { bridge.setScreenOrientation(mode); } catch { /* ignore */ }
      showHud(label);
      return;
    }
    if (mode === "auto") {
      try { (screen.orientation as any)?.unlock?.(); } catch { /* ignore */ }
      showHud(label);
      return;
    }
    // Browsers allow a rotation lock only in full screen. Enter it if needed.
    if (!document.fullscreenElement && !pseudoFullscreen) {
      await toggleFullscreen();
    }
    const so = (screen as any).orientation;
    if (so && typeof so.lock === "function") {
      try {
        await so.lock(mode);
        showHud(label);
        return;
      } catch { /* fall through */ }
    }
    showHud("Rotation lock is not supported in this browser. Use the phone app.");
  }
  async function togglePip() {
    const v = videoRef.current;
    if (!v || !document.pictureInPictureEnabled) return;
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture();
      else await v.requestPictureInPicture();
    } catch { /* ignore */ }
  }
  function zoomIn() { setViewMode("custom"); setZoom((z) => Math.min(4, +(z + 0.25).toFixed(2))); }
  function zoomOut() { setViewMode("custom"); setZoom((z) => Math.max(0.5, +(z - 0.25).toFixed(2))); }
  function zoomReset() { setZoom(1); }
  function setPlaybackTime(seconds: number | null, force = false) {
    if (!force && nativeDownloadingRef.current && seconds !== null && Number.isFinite(seconds) && seconds > 0 && seconds < 1e8) return;
    setStreamPlaybackTime(seconds);
  }
  function selectTrack(id: string) {
    const v = videoRef.current as any;
    if (!v?.audioTracks) return;
    for (let i = 0; i < v.audioTracks.length; i++) {
      v.audioTracks[i].enabled = (v.audioTracks[i].id || String(i)) === id;
    }
    setAudioTracks((prev) => prev.map((t) => ({ ...t, enabled: t.id === id })));
    setShowTrackMenu(false);
  }
  async function playInNativePlayer() {
    const G = (window as any).AndroidGallery;
    if (!G || typeof G.beginNativeVideo !== "function" || !fileUrl) {
      setNotice("Native playback is not available here.");
      return;
    }
    if (nativeVideoSaving) return;
    setNativeVideoSaving(true);
    setNotice("Downloading video for the native player…");
    let nativeId: string | null = null;
    try {
      const v = videoRef.current;
      const savedPlayback = v ? v.currentTime : 0;
      nativeDownloadingRef.current = true;
      setPlaybackTime(1e9, true);
      const id = G.beginNativeVideo(fileNameOf(item), item.mime || "video/mp4");
      if (typeof id === "string" && id.indexOf("ERR:") === 0) throw new Error(id.slice(4));
      nativeId = String(id);
      const toB64 = (bytes: Uint8Array) => {
        let s = "";
        const CH = 0x8000;
        for (let i = 0; i < bytes.length; i += CH) {
          s += String.fromCharCode.apply(null, Array.prototype.slice.call(bytes.subarray(i, i + CH)) as any);
        }
        return btoa(s);
      };
      const writeBytes = async (u8: Uint8Array) => {
        const CHUNK = 512 * 1024;
        for (let i = 0; i < u8.length; i += CHUNK) {
          const slice = u8.subarray(i, Math.min(i + CHUNK, u8.length));
          const w = G.writeNativeVideoChunk(nativeId, toB64(slice));
          if (w) throw new Error(String(w));
          if (u8.length > CHUNK) await new Promise((r) => setTimeout(r, 0));
        }
      };
      try {
        const startedAt = Date.now();
        const res = await fetch(fileUrl);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const total = Number(res.headers.get("content-length") || item.size || 0) || 0;
        const reader = res.body ? res.body.getReader() : null;
        let received = 0;
        let lastNoticeAt = 0;
        if (reader) {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0) {
              await writeBytes(value);
              received += value.byteLength;
              const now = Date.now();
              if (now - lastNoticeAt > 350) {
                lastNoticeAt = now;
                const mb = (received / (1024 * 1024)).toFixed(1);
                const pct = total > 0 ? ` (${Math.min(100, Math.round((received / total) * 100))}%)` : "";
                setNotice(`Downloading for native player… ${mb} MB${pct} · ${Math.round((now - startedAt) / 1000)}s`);
              }
              await new Promise((r) => setTimeout(r, 0));
            }
          }
        } else {
          const buf = new Uint8Array(await res.arrayBuffer());
          received = buf.byteLength;
          await writeBytes(buf);
        }
        if (received === 0) throw new Error("Telegram returned an empty file.");
      } finally {
        nativeDownloadingRef.current = false;
        setPlaybackTime(savedPlayback || 0, true);
      }
      const e = G.endNativeVideo(nativeId);
      if (e) throw new Error(String(e));
      nativeId = null;
      setNotice("Opening the native player…");
    } catch (e) {
      if (nativeId) { try { G.abortNativeVideo(nativeId); } catch { /* ignore */ } }
      setNotice(e instanceof Error ? e.message : "Could not open the native player.");
    } finally {
      setNativeVideoSaving(false);
    }
  }
  // Pointer events cover touch, pen and mouse drags. The container captures the
  // pointer, so the swipe keeps working when the finger leaves the video area.
  function onVideoPointerDown(e: PointerEvent<HTMLDivElement>) {
    if (!item || item.kind !== "video") return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    if (target && target.closest("button, input, .vp-menu, .vp-progress, .vp-topbar, .vp-bottom")) return;
    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect) return;
    if (locked) {
      // Controls are locked: do not seek or change volume. A tap only shows or
      // hides the grayed-out controls.
      lockedTapRef.current = { pointerId: e.pointerId, startX: e.clientX, startY: e.clientY, startTime: Date.now() };
      return;
    }
    gestureRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      startTime: Date.now(),
      mode: "pending",
      zone: e.clientX - rect.left < rect.width / 2 ? "brightness" : "volume",
      startVolume: volumeRef.current,
      startBrightness: brightness,
      rect,
    };
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* ignore */ }
  }
  function onVideoPointerMove(e: PointerEvent<HTMLDivElement>) {
    const lt = lockedTapRef.current;
    if (lt) {
      if (lt.pointerId === e.pointerId && (Math.abs(e.clientX - lt.startX) > 12 || Math.abs(e.clientY - lt.startY) > 12)) {
        lockedTapRef.current = null;
      }
      return;
    }
    const g = gestureRef.current;
    if (!g || g.pointerId !== e.pointerId) return;
    const dx = e.clientX - g.startX;
    const dy = e.clientY - g.startY;
    if (g.mode === "pending") {
      if (Math.max(Math.abs(dx), Math.abs(dy)) < 12) return;
      g.mode = Math.abs(dx) >= Math.abs(dy) ? "horizontal" : "vertical";
    }
    if (g.mode === "vertical") {
      const ratio = -dy / Math.max(1, g.rect.height);
      if (g.zone === "volume") {
        const next = Math.max(0, Math.min(MAX_VOLUME, g.startVolume + ratio * 2.5));
        setVolumeValue(next);
        showHud(`Volume ${Math.round(next * 100)}%`);
      } else {
        const next = Math.max(MIN_BRIGHTNESS, Math.min(MAX_BRIGHTNESS, g.startBrightness + ratio * 1.6));
        setBrightnessValue(next);
        showHud(`Brightness ${Math.round(next * 100)}%`);
      }
      if (e.cancelable) e.preventDefault();
    } else if (g.mode === "horizontal") {
      const amount = Math.min(120, Math.max(5, Math.round((Math.abs(dx) / Math.max(1, g.rect.width)) * 120)));
      showHud(dx > 0 ? `Forward ${amount}s` : `Back ${amount}s`);
      if (e.cancelable) e.preventDefault();
    }
  }
  function onVideoPointerUp(e: PointerEvent<HTMLDivElement>) {
    const lt = lockedTapRef.current;
    if (lt) {
      lockedTapRef.current = null;
      if (lt.pointerId === e.pointerId && Date.now() - lt.startTime < 400
          && Math.abs(e.clientX - lt.startX) < 12 && Math.abs(e.clientY - lt.startY) < 12) {
        if (showControlsRef.current) setShowControls(false);
        else revealControls();
      }
      return;
    }
    const g = gestureRef.current;
    if (!g || g.pointerId !== e.pointerId) return;
    gestureRef.current = null;
    try { e.currentTarget.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
    const dx = e.clientX - g.startX;
    const dy = e.clientY - g.startY;
    if (g.mode === "pending") {
      // A tap toggles the controls; a quick second tap pauses or plays.
      if (Date.now() - g.startTime < 400 && Math.abs(dx) < 12 && Math.abs(dy) < 12) {
        const now = Date.now();
        if (now - lastTapRef.current < 300) {
          if (singleTapTimerRef.current) { window.clearTimeout(singleTapTimerRef.current); singleTapTimerRef.current = null; }
          lastTapRef.current = 0;
          togglePlay();
        } else {
          lastTapRef.current = now;
          singleTapTimerRef.current = window.setTimeout(() => {
            singleTapTimerRef.current = null;
            revealControls();
          }, 300);
        }
      }
      return;
    }
    if (g.mode !== "horizontal") return;
    if (Math.abs(dx) < 40 || Math.abs(dx) < Math.abs(dy)) return;
    const v = videoRef.current;
    if (!v) return;
    const dur = v.duration || duration || 0;
    const amount = Math.min(120, Math.max(5, Math.round((Math.abs(dx) / Math.max(1, g.rect.width)) * 120)));
    const forward = dx > 0;
    const next = Math.max(0, Math.min(dur, v.currentTime + (forward ? amount : -amount)));
    v.currentTime = next;
    setCurrentTime(next);
    setPlaybackTime(next);
    showHud(forward ? `Forward ${amount}s` : `Back ${amount}s`);
  }
  function onVideoPointerCancel(e: PointerEvent<HTMLDivElement>) {
    if (gestureRef.current?.pointerId === e.pointerId) gestureRef.current = null;
    if (lockedTapRef.current?.pointerId === e.pointerId) lockedTapRef.current = null;
  }

  // Drag the seek bar: the play position follows the finger and the time shows.
  function seekToClientX(clientX: number) {
    const el = progressRef.current;
    const v = videoRef.current;
    if (!el || !v) return;
    const dur = v.duration || duration || 0;
    if (!dur) return;
    const rect = el.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const next = ratio * dur;
    v.currentTime = next;
    setCurrentTime(next);
    setPlaybackTime(next);
    showHud(fmtSec(next));
  }
  function onProgressPointerDown(e: PointerEvent<HTMLDivElement>) {
    if (locked) return;
    e.stopPropagation();
    seekingRef.current = e.pointerId;
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    seekToClientX(e.clientX);
  }
  function onProgressPointerMove(e: PointerEvent<HTMLDivElement>) {
    if (seekingRef.current !== e.pointerId) return;
    e.stopPropagation();
    if (e.cancelable) e.preventDefault();
    seekToClientX(e.clientX);
  }
  function onProgressPointerUp(e: PointerEvent<HTMLDivElement>) {
    if (seekingRef.current !== e.pointerId) return;
    seekingRef.current = null;
    try { e.currentTarget.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
    e.stopPropagation();
  }

  // Load the file URL only when the item is opened. Account videos use a range
  // stream URL, so the video starts before the full file is downloaded.
  useEffect(() => {
    setLoaded(false);
    setMediaError(null);
    setFileUrl(null);
    setProgress(null);
    setSaving(false);
    setNotice(null);
    setPlaying(false);
    setShowControls(true);
    setZoom(1);
    setViewMode("fit");
    setRate(1);
    setLoop(false);
    setCurrentTime(0);
    setDuration(0);
    setBuffered(0);
    setShowTrackMenu(false);
    setShowSpeedMenu(false);
    setShowViewMenu(false);
    setLocked(false);
    setPseudoFullscreen(false);
    setBrightness(1);
    setVolume(1);
    volumeRef.current = 1;
    setMuted(false);
    setHud(null);
    gestureRef.current = null;
    lockedTapRef.current = null;
    const resumeAt = item && item.kind === "video" ? loadPosition(item) : 0;
    resumeTimeRef.current = resumeAt;
    lastSavedRef.current = 0;
    setPlaybackTime(resumeAt);
    if (!item) return;
    let cancelled = false;
    backend
      .fileUrl(item, (loadedBytes, totalBytes) => {
        if (!cancelled) setProgress({ loaded: loadedBytes, total: totalBytes });
      })
      .then((url) => {
        if (cancelled) return;
        setFileUrl(url);
        if (item.kind !== "photo" && item.kind !== "video") setLoaded(true);
      })
      .catch((e) => {
        if (!cancelled) setMediaError(e instanceof Error ? e.message : "The file is not available.");
      });
    const currentItem = item;
    return () => {
      cancelled = true;
      setPlaybackTime(0);
      if (currentItem && currentItem.kind === "video") {
        const v = videoRef.current;
        if (v && !v.ended && v.currentTime > 0.5) savePosition(currentItem, v.currentTime, true);
      }
    };
  }, [item?.id, reloadKey]);

  // Release the audio boost graph when the video element is replaced or closed.
  useEffect(() => {
    return () => {
      const ctx = audioCtxRef.current;
      audioCtxRef.current = null;
      gainNodeRef.current = null;
      sourceNodeRef.current = null;
      if (hudTimerRef.current) window.clearTimeout(hudTimerRef.current);
      if (ctx) void ctx.close().catch(() => {});
    };
  }, [item?.id, reloadKey]);

  // Save the position when the page is closed or put away while the video is open.
  useEffect(() => {
    if (!item || item.kind !== "video") return;
    const onHide = () => {
      const v = videoRef.current;
      if (v && !v.ended && v.currentTime > 0.5) savePosition(item, v.currentTime, true);
    };
    window.addEventListener("pagehide", onHide);
    return () => window.removeEventListener("pagehide", onHide);
  }, [item]);

  // Keep the stream informed of the play position, so the look-ahead cap follows
  // playback even if timeupdate events are late or missing.
  useEffect(() => {
    if (!item || item.kind !== "video") return;
    const timer = window.setInterval(() => {
      const v = videoRef.current;
      if (v) setPlaybackTime(v.currentTime);
    }, 500);
    return () => window.clearInterval(timer);
  }, [item]);

  // Track live stream progress & errors emitted by account.ts during Service Worker video streaming.
  useEffect(() => {
    if (!item || item.kind !== "video") return;
    const onStreamProgress = (ev: Event) => {
      const d = (ev as CustomEvent<any>).detail;
      if (!d || Number(d.messageId) !== item.messageId) return;
      if (d.chatId && item.chatId && String(d.chatId) !== String(item.chatId)) return;
      const loadedVal = Math.max(0, Number(d.pos ?? d.loaded ?? 0) || 0);
      const totalVal = typeof d.total === "number" && d.total > 0 ? d.total : (item.size || null);
      setProgress({ loaded: loadedVal, total: totalVal });
    };
    const onStreamError = (ev: Event) => {
      const d = (ev as CustomEvent<any>).detail;
      if (!d || Number(d.messageId) !== item.messageId) return;
      if (d.chatId && item.chatId && String(d.chatId) !== String(item.chatId)) return;
      setMediaError(String(d.message || "The video could not be loaded."));
    };
    window.addEventListener("cg-stream-progress", onStreamProgress);
    window.addEventListener("cg-stream-error", onStreamError);
    return () => {
      window.removeEventListener("cg-stream-progress", onStreamProgress);
      window.removeEventListener("cg-stream-error", onStreamError);
    };
  }, [item]);

  // If the first picture of a video never arrives, say so instead of spinning forever.
  // Download/stream progress restarts the wait, so an active slow buffer is not cut off.
  useEffect(() => {
    if (!item || item.kind !== "video" || loaded || mediaError) return;
    const timer = window.setTimeout(() => {
      setMediaError("The video did not start in time. Telegram may be slow. Try again.");
    }, 35000);
    return () => window.clearTimeout(timer);
  }, [item, loaded, mediaError, progress]);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) return;
      if (e.key === "Escape") { onClose(); return; }
      if (item?.kind !== "video") {
        if (e.key === "ArrowLeft") go(-1);
        else if (e.key === "ArrowRight") go(1);
        return;
      }
      const v = videoRef.current;
      if (!v) return;
      if (locked && e.key !== "Escape") return;
      switch (e.key) {
        case " ":
        case "k":
          e.preventDefault();
          if (v.paused) void v.play(); else v.pause();
          break;
        case "ArrowLeft":
          e.preventDefault();
          v.currentTime = Math.max(0, v.currentTime - (e.shiftKey ? 10 : 5));
          break;
        case "ArrowRight":
          e.preventDefault();
          v.currentTime = Math.min(v.duration || 0, v.currentTime + (e.shiftKey ? 10 : 5));
          break;
        case "ArrowUp":
          e.preventDefault();
          setVolumeValue(Math.min(MAX_VOLUME, volumeRef.current + 0.1));
          break;
        case "ArrowDown":
          e.preventDefault();
          setVolumeValue(Math.max(0, volumeRef.current - 0.1));
          break;
        case "m":
          toggleMute();
          break;
        case "f":
          void toggleFullscreen();
          break;
        case "p":
          void togglePip();
          break;
        case "l":
          v.loop = !v.loop;
          setLoop(v.loop);
          break;
        case "+":
        case "=":
          zoomIn();
          break;
        case "-":
          zoomOut();
          break;
        case "0": case "1": case "2": case "3": case "4": case "5": case "6": case "7": case "8": case "9": {
          const n = Number(e.key);
          if (v.duration) v.currentTime = (v.duration * n) / 10;
          break;
        }
        default:
          break;
      }
    }
    window.addEventListener("keydown", onKey);
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = previous;
    };
      }, [go, onClose, item, locked]);

  useEffect(() => {
    if (item && index >= items.length - 3) onNeedMore?.();
  }, [index, items.length, item, onNeedMore]);

  // Auto-hide the controls while the video plays.
  useEffect(() => {
    if (!item || item.kind !== "video") return;
    const c = containerRef.current;
    if (!c) return;
    function onMove() {
      setShowControls(true);
      if (hideTimerRef.current) window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = window.setTimeout(() => {
        const v = videoRef.current;
        if (v && !v.paused) setShowControls(false);
      }, 6000);
    }
    c.addEventListener("mousemove", onMove);
    c.addEventListener("touchstart", onMove);
    onMove();
    return () => {
      c.removeEventListener("mousemove", onMove);
      c.removeEventListener("touchstart", onMove);
      if (hideTimerRef.current) window.clearTimeout(hideTimerRef.current);
    };
  }, [item, fileUrl, locked]);

  // Track fullscreen state.
  useEffect(() => {
    function onChange() { setFullscreen(!!document.fullscreenElement); }
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, []);

  // Apply the saved rotation lock when a video opens; release it when the player closes.
  useEffect(() => {
    if (!item || item.kind !== "video") return;
    const bridge = (window as any).AndroidGallery;
    if (bridge && typeof bridge.setScreenOrientation === "function") {
      try { bridge.setScreenOrientation(orientationLock); } catch { /* ignore */ }
    }
    return () => {
      const bb = (window as any).AndroidGallery;
      if (bb && typeof bb.setScreenOrientation === "function") {
        try { bb.setScreenOrientation("auto"); } catch { /* ignore */ }
      }
      try { (screen.orientation as any)?.unlock?.(); } catch { /* ignore */ }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item?.id, item?.kind]);

  // Keep the page from scrolling behind the fixed player, and re-fit on rotation.
  useEffect(() => {
    if (!pseudoFullscreen) return;
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    function refit() { window.scrollTo(0, 0); }
    window.addEventListener("resize", refit);
    window.addEventListener("orientationchange", refit);
    return () => {
      document.body.style.overflow = previous;
      window.removeEventListener("resize", refit);
      window.removeEventListener("orientationchange", refit);
    };
  }, [pseudoFullscreen]);

  // Sync audio tracks when the browser exposes them.
  useEffect(() => {
    if (!item || item.kind !== "video") return;
    const v = videoRef.current;
    if (!v) return;
    function sync() {
      const list = (v as any).audioTracks;
      if (!list) { setAudioTracks([]); return; }
      const arr: any[] = [];
      for (let i = 0; i < list.length; i++) arr.push(list[i]);
      setAudioTracks(arr.map((t, i) => ({
        id: t.id || String(i),
        label: t.label || t.language || `Track ${i + 1}`,
        language: t.language || "",
        enabled: !!t.enabled,
      })));
    }
    sync();
    const timer = window.setInterval(sync, 500);
    const stop = window.setTimeout(() => window.clearInterval(timer), 6000);
    return () => { window.clearInterval(timer); window.clearTimeout(stop); };
  }, [item, fileUrl, reloadKey]);

  // Track PiP state.
  useEffect(() => {
    const v = videoRef.current;
    if (!v || item?.kind !== "video") return;
    function onEnter() { setPip(true); }
    function onLeave() { setPip(false); }
    v.addEventListener("enterpictureinpicture", onEnter);
    v.addEventListener("leavepictureinpicture", onLeave);
    return () => {
      v.removeEventListener("enterpictureinpicture", onEnter);
      v.removeEventListener("leavepictureinpicture", onLeave);
    };
  }, [item, fileUrl]);

  // Load the opened audio file into the shared audio player. Closing the viewer
  // does not stop it, so the audio keeps playing in the background.
  useEffect(() => {
    if (!item || item.kind !== "audio" || !fileUrl) return;
    openAudio(item, fileUrl);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item?.id, item?.kind, fileUrl]);

  // Close menus when clicking outside them.
  useEffect(() => {
    if (!showTrackMenu && !showSpeedMenu && !showViewMenu && !showRotateMenu) return;
    function onDocClick(e: MouseEvent) {
      const t = e.target as HTMLElement | null;
      if (t && (t.closest(".vp-menu-wrap") || t.closest(".vp-menu"))) return;
      setShowTrackMenu(false);
      setShowSpeedMenu(false);
      setShowViewMenu(false);
      setShowRotateMenu(false);
    }
    document.addEventListener("mousedown", onDocClick);
    return () => document.removeEventListener("mousedown", onDocClick);
  }, [showTrackMenu, showSpeedMenu, showViewMenu, showRotateMenu]);

  if (!item) return null;

  const syncPlayhead = () => {
    const v = videoRef.current;
    if (!v) return;
    setPlaybackTime(v.currentTime);
    // Save the position about once a second while the video plays.
    const now = Date.now();
    if (item.kind === "video" && v.currentTime > 0.5 && now - lastSavedRef.current > 1000) {
      lastSavedRef.current = now;
      savePosition(item, v.currentTime);
    }
  };

  async function download() {
    if (!item || saving) return;
    setSaving(true);
    setNotice(null);
    try {
      await backend.saveFile(item);
    } catch (e) {
      setNotice(e instanceof Error ? e.message : "Could not download this file.");
    } finally {
      setSaving(false);
    }
  }

  const date = new Date(item.date * 1000);
  const metaParts = [
    item.width && item.height ? `${item.width} × ${item.height}` : null,
    (item.kind === "video" || item.kind === "audio") && item.duration ? formatDuration(item.duration) : null,
    item.size ? formatSize(item.size) : null,
    `Message #${item.messageId}`,
  ].filter(Boolean);
  const isStreamingUrl = !!fileUrl && fileUrl.includes("__tgstream/video");
  const progressText =
    item.kind === "video"
      ? progress
        ? isStreamingUrl
          ? progress.total && progress.total > 0
            ? `Buffering video… ${(progress.loaded / (1024 * 1024)).toFixed(1)} MB (${Math.min(100, Math.round((progress.loaded / progress.total) * 100))}%)`
            : `Buffering video… ${(progress.loaded / (1024 * 1024)).toFixed(1)} MB`
          : progress.total && progress.total > 0
            ? `Loading the full video… ${Math.min(100, Math.round((progress.loaded / progress.total) * 100))}%`
            : "Loading the full video…"
        : isStreamingUrl
          ? "Starting video stream…"
          : null
      : null;

  return (
    <div className="viewer" role="dialog" aria-modal="true" aria-label="Media viewer">
      <div className="viewer-inner">
        <div className="viewer-top">
          <div className="viewer-title">
            <strong>{formatFullDate(date)}</strong>
            <span>{formatTime(date)}</span>
          </div>
          <div className="viewer-actions">
            <button
              type="button"
              className="viewer-btn"
              onClick={() => void download()}
              disabled={saving || locked}
              title="Download"
              aria-label="Download file"
            >
              {saving ? <Spinner small /> : <DownloadIcon width={20} height={20} />}
            </button>
            <button type="button" className="viewer-btn" onClick={onClose} title="Close (Esc)" aria-label="Close viewer">
              <CloseIcon width={20} height={20} />
            </button>
          </div>
        </div>

        <div className="viewer-stage">
          {!loaded && !mediaError ? (
            <div className="viewer-loading">
              <Spinner />
              {progressText ? <p className="viewer-loading-text">{progressText}</p> : null}
            </div>
          ) : null}

          {mediaError ? (
            <div className="viewer-error">
              Could not load this file from Telegram.
              <span>{mediaError}</span>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", justifyContent: "center" }}>
                <button type="button" className="btn btn-secondary viewer-retry" onClick={() => setReloadKey((k) => k + 1)}>
                  Try again
                </button>
                {item.kind === "video" && fileUrl && (window as any).AndroidGallery?.beginNativeVideo ? (
                  <button
                    type="button"
                    className="btn btn-primary viewer-retry"
                    disabled={nativeVideoSaving}
                    onClick={() => void playInNativePlayer()}
                  >
                    {nativeVideoSaving ? "Downloading…" : "Open in native player"}
                  </button>
                ) : null}
              </div>
            </div>
          ) : fileUrl ? (
            item.kind === "photo" ? (
              <img
                key={item.id}
                className={loaded ? "viewer-media show" : "viewer-media"}
                src={fileUrl}
                alt={item.caption || "Photo"}
                draggable={false}
                onLoad={() => setLoaded(true)}
                onError={() => setMediaError("The file is not available.")}
              />
            ) : item.kind === "audio" ? (
              <AudioPanel item={item} />
            ) : item.kind === "document" && (item.mime || "").toLowerCase() === "application/pdf" ? (
              <iframe
                key={item.id}
                className="viewer-media show"
                src={fileUrl}
                title={item.fileName || "PDF"}
                style={{ width: "100%", height: "100%", border: "none", background: "#fff" }}
                onLoad={() => setLoaded(true)}
              />
            ) : item.kind === "document" || item.kind === "apk" || item.kind === "other" ? (
              <div className="viewer-file">
                {item.kind === "apk" ? <PackageIcon width={48} height={48} /> : <FileIcon width={48} height={48} />}
                <div className="viewer-file-name">{item.fileName || item.kind.toUpperCase()}</div>
                {item.size ? <div className="viewer-file-size">{formatSize(item.size)}</div> : null}
                <p className="viewer-file-hint">Press Download to save this file.</p>
              </div>
            ) : (
              <div
                ref={containerRef}
                className={`vp-container ${pseudoFullscreen ? "vp-pseudo-fullscreen" : ""}`}
                onMouseMove={revealControls}
                onPointerDown={onVideoPointerDown}
                onPointerMove={onVideoPointerMove}
                onPointerUp={onVideoPointerUp}
                onPointerCancel={onVideoPointerCancel}
              >
                <div className="vp-video-wrap" style={{ overflow: "hidden" }}>
                  <video
                    key={`${item.id}:${reloadKey}`}
                    ref={videoRef}
                    className={loaded ? "viewer-media show" : "viewer-media"}
                    src={fileUrl}
                    playsInline
                    preload="auto"
                    loop={loop}
                    style={{
                      transform: viewMode === "custom" ? `scale(${zoom})` : "scale(1)",
                      objectFit: viewMode === "fill" ? "cover" : viewMode === "stretch" ? "fill" : viewMode === "original" ? "none" : "contain",
                      filter: `brightness(${brightness})`,
                      transformOrigin: "center center",
                      transition: "transform 0.12s ease",
                    }}
                    onLoadedMetadata={() => {
                      setLoaded(true);
                      const v = videoRef.current;
                      if (v) {
                        setDuration(v.duration || 0);
                        setVolume(v.volume);
                        volumeRef.current = v.volume;
                        setMuted(v.muted);
                        setRate(v.playbackRate);
                        setLoop(v.loop);
                      }
                      const resumeAt = resumeTimeRef.current;
                      resumeTimeRef.current = 0;
                      if (v && resumeAt > 0 && (!Number.isFinite(v.duration) || v.duration <= 0 || resumeAt < v.duration - 1)) {
                        window.setTimeout(() => {
                          if (videoRef.current === v) {
                            try { v.currentTime = resumeAt; } catch { /* ignore */ }
                            setPlaybackTime(resumeAt);
                          }
                        }, 0);
                      }
                      syncPlayhead();
                    }}
                    onLoadedData={() => setLoaded(true)}
                    onPlay={() => { setPlaying(true); revealControls(); syncPlayhead(); }}
                    onPlaying={() => { setPlaying(true); syncPlayhead(); }}
                    onPause={() => {
                      setPlaying(false);
                      setShowControls(true);
                      const v = videoRef.current;
                      if (v && !v.ended && v.currentTime > 0.5) savePosition(item, v.currentTime, true);
                      syncPlayhead();
                    }}
                    onTimeUpdate={() => {
                      const v = videoRef.current;
                      if (!v) return;
                      setCurrentTime(v.currentTime);
                      syncPlayhead();
                    }}
                    onDurationChange={() => { const v = videoRef.current; if (v) setDuration(v.duration || 0); }}
                    onVolumeChange={() => {
                      const v = videoRef.current;
                      if (!v) return;
                      if (!gainNodeRef.current) {
                        setVolume(v.volume);
                        volumeRef.current = v.volume;
                      }
                      setMuted(v.muted);
                    }}
                    onRateChange={() => { const v = videoRef.current; if (v) setRate(v.playbackRate); }}
                    onProgress={() => {
                      const v = videoRef.current;
                      if (!v || !v.buffered.length) return;
                      try { setBuffered(v.buffered.end(v.buffered.length - 1)); } catch { /* ignore */ }
                    }}
                    onSeeking={syncPlayhead}
                    onSeeked={() => {
                      syncPlayhead();
                      const v = videoRef.current;
                      if (v && !v.ended && v.currentTime > 0.5) savePosition(item, v.currentTime, true);
                    }}
                    onEnded={() => { savePosition(item, null, true); setPlaying(false); setShowControls(true); }}
                    onError={() => {
                      const streamMsg = backend.streamError?.(item);
                      if (streamMsg) {
                        setMediaError(streamMsg);
                        return;
                      }
                      const me = videoRef.current?.error;
                      if (me) {
                        const codeMap: Record<number, string> = {
                          1: "Playback aborted.",
                          2: "Network error while streaming the video.",
                          3: "Video could not be decoded in WebView (try Open in native player).",
                          4: "Video format or stream is not supported in WebView (try Open in native player).",
                        };
                        setMediaError(codeMap[me.code] || me.message || `Video error (code ${me.code}).`);
                      } else {
                        setMediaError("The video could not be loaded.");
                      }
                    }}
                  />
                </div>

                {hud ? <div className="vp-hud">{hud}</div> : null}
                <div className="vp-overlay" style={{ opacity: showControls ? 1 : 0, pointerEvents: showControls ? "auto" : "none" }}>
                  <div className="vp-hint">Swipe left / right to seek · Swipe up on the left for brightness · Swipe up on the right for volume</div>
                  <div className="vp-topbar">
                    <div className="vp-spacer" />
                    <div className="vp-menu-wrap">
                      <button type="button" className={`vp-btn ${orientationLock !== "auto" ? "active" : ""}`} onClick={() => { setShowRotateMenu((s) => !s); setShowTrackMenu(false); setShowSpeedMenu(false); setShowViewMenu(false); }} disabled={locked} title="Screen rotation lock">Rotate: {orientationLock === "auto" ? "Auto" : orientationLock === "portrait" ? "Portrait" : "Landscape"}</button>
                      {showRotateMenu ? (
                        <div className="vp-menu">
                          <button type="button" className={orientationLock === "auto" ? "vp-menu-item active" : "vp-menu-item"} onClick={() => void applyOrientationLock("auto")}>Auto rotation</button>
                          <button type="button" className={orientationLock === "landscape" ? "vp-menu-item active" : "vp-menu-item"} onClick={() => void applyOrientationLock("landscape")}>Lock landscape</button>
                          <button type="button" className={orientationLock === "portrait" ? "vp-menu-item active" : "vp-menu-item"} onClick={() => void applyOrientationLock("portrait")}>Lock portrait</button>
                        </div>
                      ) : null}
                    </div>
                    <button type="button" className="vp-btn" onClick={() => setShowControls(false)} disabled={locked} title="Hide controls">Hide</button>
                    <button type="button" className={`vp-btn ${locked ? "active" : ""}`} onClick={toggleLock} title={locked ? "Unlock controls" : "Lock controls (hide them from taps)"}>{locked ? "Unlock" : "Lock"}</button>
                    <button type="button" className="vp-btn" onClick={() => void togglePip()} disabled={!document.pictureInPictureEnabled || locked} title="Picture in picture">PiP</button>
                    <button type="button" className="vp-btn" onClick={() => void toggleFullscreen()} disabled={locked} title="Full screen (f)">{fullscreen || pseudoFullscreen ? "Exit" : "Full"}</button>
                  </div>

                  <div className="vp-center">
                    {!playing ? (
                      <button type="button" className="vp-center-play" onClick={togglePlay} disabled={locked} aria-label="Resume video">Play</button>
                    ) : null}
                  </div>

                  <div className="vp-bottom">
                    <div
                      ref={progressRef}
                      className="vp-progress"
                      style={{ touchAction: "none" }}
                      onPointerDown={onProgressPointerDown}
                      onPointerMove={onProgressPointerMove}
                      onPointerUp={onProgressPointerUp}
                      onPointerCancel={onProgressPointerUp}
                    >
                      <div className="vp-buffered" style={{ width: duration ? `${(buffered / duration) * 100}%` : "0%" }} />
                      <div className="vp-played" style={{ width: duration ? `${(currentTime / duration) * 100}%` : "0%" }} />
                      <div className="vp-thumb" style={{ left: duration ? `${(currentTime / duration) * 100}%` : "0%" }} />
                    </div>
                    <div className="vp-row">
                      <button type="button" className="vp-btn" onClick={togglePlay} disabled={locked} title="Play/Pause (space)">{playing ? "Pause" : "Play"}</button>
                      <button type="button" className="vp-btn" onClick={() => skip(-10)} disabled={locked} title="Back 10s">-10</button>
                      <button type="button" className="vp-btn" onClick={() => skip(10)} disabled={locked} title="Forward 10s">+10</button>
                      <span className="vp-time">{fmtSec(currentTime)} / {fmtSec(duration)}</span>
                      <div className="vp-spacer" />
                      <input
                        type="range"
                        min={0}
                        max={MAX_VOLUME}
                        step={0.01}
                        value={muted ? 0 : volume}
                        onChange={(e) => setVolumeValue(Number(e.target.value))}
                        className="vp-volume"
                        disabled={locked}
                        title={`Volume ${Math.round(volume * 100)}%`}
                      />
                      <button type="button" className="vp-btn" onClick={toggleMute} disabled={locked} title="Mute (m)">{muted || volume === 0 ? "Mute" : "Vol"}</button>
                      <div className="vp-menu-wrap">
                        <button type="button" className="vp-btn" onClick={() => { setShowSpeedMenu((s) => !s); setShowTrackMenu(false); setShowViewMenu(false); setShowRotateMenu(false); }} disabled={locked} title="Speed">{rate}x</button>
                        {showSpeedMenu ? (
                          <div className="vp-menu">
                            {[0.5, 0.75, 1, 1.25, 1.5, 2].map((r) => (
                              <button key={r} type="button" className={rate === r ? "vp-menu-item active" : "vp-menu-item"} onClick={() => { setRateValue(r); setShowSpeedMenu(false); }}>{r}x</button>
                            ))}
                          </div>
                        ) : null}
                      </div>
                      <button type="button" className={`vp-btn ${loop ? "active" : ""}`} onClick={() => { const v = videoRef.current; if (v) { v.loop = !v.loop; setLoop(v.loop); } }} disabled={locked} title="Loop (l)">Loop</button>
                      <button type="button" className="vp-btn" onClick={zoomOut} disabled={locked} title="Zoom out">-</button>
                      <span className="vp-zoom">{Math.round(zoom * 100)}%</span>
                      <button type="button" className="vp-btn" onClick={zoomIn} disabled={locked} title="Zoom in">+</button>
                      <button type="button" className="vp-btn" onClick={zoomReset} disabled={locked} title="Reset zoom">Reset</button>
                      <div className="vp-menu-wrap">
                        <button type="button" className="vp-btn" onClick={() => { setShowViewMenu((s) => !s); setShowSpeedMenu(false); setShowTrackMenu(false); setShowRotateMenu(false); }} disabled={locked} title="View mode">View</button>
                        {showViewMenu ? (
                          <div className="vp-menu">
                            {[
                              { id: "fit", label: "Fit" },
                              { id: "fill", label: "Fill (crop)" },
                              { id: "stretch", label: "Stretch" },
                              { id: "original", label: "Original" },
                            ].map((m) => (
                              <button key={m.id} type="button" className={viewMode === m.id ? "vp-menu-item active" : "vp-menu-item"} onClick={() => { setViewMode(m.id as typeof viewMode); setZoom(1); setShowViewMenu(false); }}>
                                {m.label}
                              </button>
                            ))}
                            <button type="button" className={viewMode === "custom" ? "vp-menu-item active" : "vp-menu-item"} onClick={() => { setViewMode("custom"); setShowViewMenu(false); }}>
                              Custom zoom
                            </button>
                          </div>
                        ) : null}
                      </div>
                      <button type="button" className="vp-btn" onClick={async () => { try { await navigator.clipboard.writeText(new URL(fileUrl!, window.location.origin).href); } catch { /* ignore */ } }} disabled={locked} title="Copy link">Copy</button>
                      {!(window as any).AndroidGallery?.beginNativeVideo ? (
                      <div className="vp-menu-wrap">
                        <button type="button" className="vp-btn" onClick={() => {
                          setShowTrackMenu((s) => !s); setShowSpeedMenu(false); setShowViewMenu(false); setShowRotateMenu(false);
                        }} disabled={locked} title="Audio tracks">Audio</button>
                        {showTrackMenu ? (
                          <div className="vp-menu">
                            {audioTracks.length > 1 ? (
                              audioTracks.map((t) => (
                                <button key={t.id} type="button" className={t.enabled ? "vp-menu-item active" : "vp-menu-item"} onClick={() => selectTrack(t.id)}>
                                  {t.label}{t.language ? ` (${t.language})` : ""}
                                </button>
                              ))
                            ) : (
                              <div className="vp-menu-item" style={{ cursor: "default", opacity: 0.8 }}>
                                Only the default audio track is available in this browser. Chrome and Firefox play the first track only; Safari can switch tracks.
                              </div>
                            )}
                          </div>
                        ) : null}
                      </div>
                      ) : null}
                    </div>
                  </div>
                </div>
              </div>
            )
          ) : null}
        </div>

        {index > 0 ? (
          <button type="button" className="viewer-nav prev" onClick={() => go(-1)} disabled={locked} aria-label="Previous item">
            <ChevronLeftIcon width={24} height={24} />
          </button>
        ) : null}
        {index < items.length - 1 ? (
          <button type="button" className="viewer-nav next" onClick={() => go(1)} disabled={locked} aria-label="Next item">
            <ChevronRightIcon width={24} height={24} />
          </button>
        ) : null}

        <div className="viewer-foot">
          <div className="viewer-filename">{fileNameOf(item)}</div>
          {item.caption ? <div className="viewer-caption">{item.caption}</div> : null}
          <div className="viewer-meta">{metaParts.join(" · ")}</div>
          {notice ? <div className="viewer-notice">{notice}</div> : null}
        </div>
      </div>

      {showAudioConfirm ? (
        <div className="viewer" role="dialog" aria-modal="true" style={{ zIndex: 1000 }}>
          <div className="viewer-inner" style={{ maxWidth: 420, margin: "auto" }}>
            <div className="viewer-foot" style={{ padding: 20 }}>
              <p style={{ margin: 0, marginBottom: 16 }}>
                Audio track switching is not available in this player. To switch audio tracks, the video must be opened in the native video player, which downloads the full file first. Continue?
              </p>
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                <button type="button" className="viewer-btn" onClick={() => setShowAudioConfirm(false)}>Cancel</button>
                <button type="button" className="viewer-btn" onClick={() => { setShowAudioConfirm(false); void playInNativePlayer(); }}>OK</button>
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
