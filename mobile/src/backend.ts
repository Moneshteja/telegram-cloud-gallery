import { botBackend } from "./backendBot";
import type { Backend } from "./types";

// Test hook: a browser test can set window.__TG_MOCK__ before the app loads.
// In the phone app it is undefined, so the real Telegram bot API is used.
const mock =
  typeof window !== "undefined" ? (window as unknown as { __TG_MOCK__?: Backend }).__TG_MOCK__ : undefined;

export const backend: Backend = mock ?? botBackend;
