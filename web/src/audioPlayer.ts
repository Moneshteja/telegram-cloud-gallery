import { useEffect, useState } from "react";
import type { MediaItem } from "./types";

// One audio element for the whole app. It lives outside React, so the sound
// keeps playing when the viewer closes or the user moves to another page.
export type AudioPlayerState = {
  item: MediaItem | null;
  playing: boolean;
  ready: boolean;
  blocked: boolean;
  currentTime: number;
  duration: number;
  error: string | null;
};

const EMPTY: AudioPlayerState = {
  item: null,
  playing: false,
  ready: false,
  blocked: false,
  currentTime: 0,
  duration: 0,
  error: null,
};

let audioEl: HTMLAudioElement | null = null;
let state: AudioPlayerState = EMPTY;
const listeners = new Set<() => void>();

function emit(): void {
  for (const fn of listeners) {
    try { fn(); } catch { /* ignore */ }
  }
}

function update(patch: Partial<AudioPlayerState>): void {
  state = { ...state, ...patch };
  emit();
}

export function getAudioState(): AudioPlayerState {
  return state;
}

export function subscribeAudio(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

// React hook: the component re-renders when the player state changes.
export function useAudioPlayerState(): AudioPlayerState {
  const [snapshot, setSnapshot] = useState<AudioPlayerState>(getAudioState);
  useEffect(() => {
    setSnapshot(getAudioState());
    return subscribeAudio(() => setSnapshot(getAudioState()));
  }, []);
  return snapshot;
}

export function fmtAudioTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function audioKey(item: MediaItem): string {
  return `${item.accountId || ""}:${item.chatId || ""}:${item.messageId}`;
}

export function audioTitle(item: MediaItem): string {
  if (item.fileName) return item.fileName;
  if (item.caption) return item.caption.replace(/\s+/g, " ").trim().slice(0, 80);
  return `Audio #${item.messageId}`;
}

function setSessionState(value: "playing" | "paused" | "none"): void {
  try {
    if ("mediaSession" in navigator) navigator.mediaSession.playbackState = value;
  } catch { /* ignore */ }
}

// Lock-screen and notification controls (Android, desktop).
function updateMediaSession(item: MediaItem | null): void {
  try {
    if (!("mediaSession" in navigator)) return;
    const ms = navigator.mediaSession as any;
    if (!item) {
      ms.metadata = null;
      ms.playbackState = "none";
      return;
    }
    if (typeof MediaMetadata !== "undefined") {
      ms.metadata = new MediaMetadata({
        title: audioTitle(item),
        artist: "Telegram Cloud Gallery",
        album: "Telegram Cloud Gallery",
      });
    }
    const set = (action: string, handler: (details?: any) => void) => {
      try { ms.setActionHandler(action, handler); } catch { /* ignore */ }
    };
    set("play", () => { void startPlayback(); });
    set("pause", () => { audioEl?.pause(); });
    set("stop", () => stopAudio());
    set("seekbackward", (d) => seekAudio(state.currentTime - (Number(d?.seekOffset) || 10)));
    set("seekforward", (d) => seekAudio(state.currentTime + (Number(d?.seekOffset) || 10)));
    set("seekto", (d) => { if (d && typeof d.seekTime === "number") seekAudio(d.seekTime); });
  } catch { /* ignore */ }
}

function ensureEl(): HTMLAudioElement {
  if (audioEl) return audioEl;
  const a = document.createElement("audio");
  a.preload = "auto";
  a.setAttribute("playsinline", "");
  a.style.display = "none";
  a.addEventListener("play", () => {
    setSessionState("playing");
    update({ playing: true, blocked: false, error: null });
  });
  a.addEventListener("pause", () => {
    if (state.item) setSessionState("paused");
    update({ playing: false });
  });
  a.addEventListener("timeupdate", () => {
    update({ currentTime: a.currentTime });
  });
  a.addEventListener("durationchange", () => {
    if (Number.isFinite(a.duration) && a.duration > 0) update({ duration: a.duration });
  });
  a.addEventListener("loadedmetadata", () => {
    update({
      ready: true,
      duration: Number.isFinite(a.duration) && a.duration > 0 ? a.duration : state.duration,
    });
  });
  a.addEventListener("ended", () => {
    setSessionState("paused");
    update({ playing: false, currentTime: state.duration || a.currentTime });
  });
  a.addEventListener("error", () => {
    if (state.item && a.getAttribute("src")) {
      update({ playing: false, error: "The audio could not be played." });
    }
  });
  document.body.appendChild(a);
  audioEl = a;
  return a;
}

async function startPlayback(): Promise<void> {
  const a = audioEl;
  if (!a || !state.item) return;
  try {
    await a.play();
    update({ blocked: false, error: null });
  } catch (e) {
    const name = (e as { name?: string } | null)?.name || "";
    if (name === "NotAllowedError") update({ playing: false, blocked: true });
    else if (name !== "AbortError") update({ playing: false, error: "The audio could not be played." });
  }
}

// Put an audio file into the player and try to start it.
export function openAudio(item: MediaItem, url: string): void {
  const a = ensureEl();
  if (state.item && audioKey(state.item) === audioKey(item)) return;
  a.pause();
  state = {
    item,
    playing: false,
    ready: false,
    blocked: false,
    currentTime: 0,
    duration: Number(item.duration) || 0,
    error: null,
  };
  emit();
  a.src = url;
  a.load();
  updateMediaSession(item);
  void startPlayback();
}

export function toggleAudioPlay(): void {
  const a = audioEl;
  if (!a || !state.item) return;
  if (a.paused || a.ended) {
    if (a.ended) {
      try { a.currentTime = 0; } catch { /* ignore */ }
    }
    void startPlayback();
  } else {
    a.pause();
  }
}

export function seekAudio(seconds: number): void {
  const a = audioEl;
  if (!a || !state.item) return;
  const dur = Number.isFinite(a.duration) && a.duration > 0 ? a.duration : state.duration;
  const t = Math.max(0, Math.min(dur || 0, Number.isFinite(seconds) ? seconds : 0));
  try { a.currentTime = t; } catch { /* ignore */ }
  update({ currentTime: t });
}

export function stopAudio(): void {
  const a = audioEl;
  state = EMPTY;
  if (a) {
    a.pause();
    a.removeAttribute("src");
    try { a.load(); } catch { /* ignore */ }
  }
  updateMediaSession(null);
  emit();
}
