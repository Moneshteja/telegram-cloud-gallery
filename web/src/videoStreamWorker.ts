// Registers this page's own video stream worker and waits until it controls the page.
// A worker with a wider scope can control this page too (for example an old worker at
// the site root after the app moved to /telegram-cloud-gallery/). That worker does not
// know the new video path, so a controller alone is not enough: it must be our worker.

let streamWorkerPromise: Promise<boolean> | null = null;

export function prepareVideoStream(): Promise<boolean> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator) || !navigator.serviceWorker) {
    return Promise.resolve(false);
  }
  if (typeof window !== "undefined" && !window.isSecureContext) return Promise.resolve(false);
  let swUrl = "";
  try {
    swUrl = new URL("./sw.js", window.location.href).href;
  } catch {
    /* ignore */
  }
  const ourController = (): boolean => {
    const c = navigator.serviceWorker.controller;
    return Boolean(c && (!swUrl || c.scriptURL === swUrl));
  };
  if (ourController()) return Promise.resolve(true);
  if (streamWorkerPromise) return streamWorkerPromise;
  streamWorkerPromise = (async () => {
    try {
      // Under a sub-path, remove an old worker from the site root. It would only get in the way.
      try {
        const ourScope = new URL("./", window.location.href).href;
        for (const old of await navigator.serviceWorker.getRegistrations()) {
          const script = (old.active || old.installing || old.waiting)?.scriptURL || "";
          if (old.scope !== ourScope && ourScope.startsWith(old.scope) && script.endsWith("/sw.js")) {
            await old.unregister().catch(() => false);
          }
        }
      } catch {
        /* ignore */
      }
      const reg = await navigator.serviceWorker.register("./sw.js", { scope: "./", updateViaCache: "none" });
      const deadline = Date.now() + 8000;
      // Wait for the worker to become active, but never wait forever if it fails to install.
      while (!reg.active && Date.now() < deadline) {
        await new Promise((resolve) => window.setTimeout(resolve, 100));
      }
      if (!ourController() && reg.active) {
        // The worker may already be active from another tab. Ask it to take this page.
        try {
          reg.active.postMessage({ type: "claim" });
        } catch {
          /* ignore */
        }
      }
      if (!ourController()) {
        await new Promise<void>((resolve) => {
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            navigator.serviceWorker.removeEventListener("controllerchange", onChange);
            window.clearTimeout(timer);
            resolve();
          };
          const onChange = () => {
            if (ourController()) finish();
          };
          const timer = window.setTimeout(finish, Math.max(0, deadline - Date.now()));
          navigator.serviceWorker.addEventListener("controllerchange", onChange);
          if (ourController()) finish();
        });
      }
      const ok = ourController();
      if (!ok) console.warn("CG stream: our service worker is not controlling this page yet.");
      return ok;
    } catch (e) {
      console.warn("CG stream: service worker registration failed.", e);
      return false;
    } finally {
      streamWorkerPromise = null;
    }
  })();
  return streamWorkerPromise;
}
