import { accountBackend } from "./account";
import type { Backend } from "./types";

// Test hook: a browser test can set window.__TG_MOCK__ before the app loads.
const mock =
  typeof window !== "undefined" ? (window as unknown as { __TG_MOCK__?: Backend }).__TG_MOCK__ : undefined;

export const backend: Backend = mock ?? (accountBackend as unknown as Backend);

export { accountBackend };