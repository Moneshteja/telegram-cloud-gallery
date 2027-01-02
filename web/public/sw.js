// Telegram Cloud Gallery video stream worker (v3).
// Serves account videos to the page as byte ranges (HTTP Range).
// The page supplies bytes from Telegram on demand, so the browser can play,
// buffer ahead and seek like a normal video URL, without downloading the whole file.
const STREAM_VERSION = 5;
// The app can live under a path (for example /telegram-cloud-gallery/ on GitHub Pages),
// so the stream path is built from the worker scope, not from the site root.
function streamPrefix() {
  try {
    const path = new URL(self.registration.scope).pathname;
    return (path.endsWith("/") ? path : path + "/") + "__tgstream/";
  } catch {
    return "/__tgstream/";
  }
}

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

// A page that was opened before this worker became active can ask to be controlled,
// so it does not have to reload first.
self.addEventListener("message", (event) => {
  const data = event.data || {};
  if (data.type === "claim") {
    event.waitUntil(self.clients.claim());
  }
});

// Tapping a backup notification in Android Chrome focuses the existing tab or opens Backup.
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const targetPath = (event.notification.data && event.notification.data.url) || "./?view=backup";
  const targetUrl = new URL(targetPath, self.registration.scope).href;
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if (client.url.startsWith(self.registration.scope) && "focus" in client) {
          return client.focus();
        }
      }
      if (self.clients.openWindow) return self.clients.openWindow(targetUrl);
      return undefined;
    }),
  );
});

function parseRange(header, total) {
  const whole = { isRange: false, start: 0, end: total > 0 ? total - 1 : -1 };
  if (!header || header.includes(",")) return whole;
  const m = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!m) return whole;
  const a = m[1] === "" ? null : Number(m[1]);
  const b = m[2] === "" ? null : Number(m[2]);
  if ((a === null && b === null) || Number.isNaN(a) || Number.isNaN(b)) return whole;
  if (a === null) {
    // Suffix range: the last N bytes.
    return { isRange: true, start: total > 0 ? Math.max(0, total - b) : 0, end: total > 0 ? total - 1 : -1 };
  }
  let end = total > 0 ? total - 1 : -1;
  if (b !== null) end = total > 0 ? Math.min(b, total - 1) : b;
  return { isRange: true, start: a, end };
}

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  // The page calls this now and then while a video plays. Each call wakes the
  // worker and resets its idle timer, so it is not stopped in the middle of a video.
  const PREFIX = streamPrefix();
  if (url.pathname === PREFIX + "ping") {
    event.respondWith(
      new Response("ok", { status: 200, headers: { "Content-Type": "text/plain", "Cache-Control": "no-store" } }),
    );
    return;
  }
  if (!url.pathname.startsWith(PREFIX)) return;
  if (event.request.method !== "GET") return;
  event.respondWith(handleStream(event, url));
});

function safeStreamMime(raw) {
  const clean = String(raw || "").split(";")[0].trim().toLowerCase();
  if (/^(video|audio)\/[a-z0-9.+-]+$/.test(clean)) return { mime: clean, safeInline: true };
  return { mime: "application/octet-stream", safeInline: false };
}

async function handleStream(event, url) {
  const total = Number(url.searchParams.get("size") || 0);
  const { mime, safeInline } = safeStreamMime(url.searchParams.get("mime") || "video/mp4");
  const parsed = parseRange(event.request.headers.get("Range"), total);
  if ((total > 0 && parsed.start >= total) || (parsed.isRange && parsed.end >= 0 && parsed.end < parsed.start)) {
    return new Response(null, {
      status: 416,
      headers: {
        "Content-Range": `bytes */${total}`,
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "sandbox",
      },
    });
  }
  const start = parsed.start;
  let end = parsed.end;
  if (total > 0 && (end < 0 || end >= total)) end = total - 1;
  const length = end >= start ? end - start + 1 : null;

  let clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  if (!clients.length) {
    await new Promise((r) => setTimeout(r, 100));
    clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  }
  const client =
    clients.find((c) => c.id === event.clientId) ||
    clients.find((c) => c.url && c.url.startsWith(self.registration.scope)) ||
    clients[0];
  if (!client) return new Response("No page can load this video.", { status: 503 });

  const channel = new MessageChannel();
  let controller = null;
  let closed = false;
  const closePort = () => {
    try {
      channel.port1.onmessage = null;
      channel.port1.close();
    } catch {
      /* ignore */
    }
  };

  // The page sends one chunk for each pull, so the browser controls how much is fetched.
  const stream = new ReadableStream({
    start(ctrl) {
      controller = ctrl;
      channel.port1.onmessage = (msg) => {
        if (closed) return;
        const data = msg.data || {};
        try {
          if (data.type === "chunk" && data.buffer) {
            controller.enqueue(new Uint8Array(data.buffer));
          } else if (data.type === "done") {
            closed = true;
            closePort();
            controller.close();
          } else if (data.type === "error") {
            closed = true;
            closePort();
            controller.error(new Error(data.message || "Could not load this video."));
          }
        } catch {
          /* the browser may have closed the stream already */
        }
      };
      channel.port1.start();
    },
    pull() {
      if (!closed) {
        try {
          channel.port1.postMessage({ type: "pull" });
        } catch {
          /* ignore */
        }
      }
    },
    cancel() {
      closed = true;
      try {
        channel.port1.postMessage({ type: "cancel" });
      } catch {
        /* ignore */
      }
      closePort();
    },
  });

  // Ask the page for the bytes. Only the page holds the Telegram account session.
  client.postMessage(
    { type: "tg-range-request", search: url.search, start, end: length !== null ? end : -1 },
    [channel.port2],
  );

  const headers = new Headers();
  headers.set("Content-Type", mime);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Content-Security-Policy", "sandbox");
  if (!safeInline) headers.set("Content-Disposition", "attachment");
  headers.set("Accept-Ranges", "bytes");
  headers.set("Cache-Control", "no-store");
  headers.set("X-Stream-Worker", String(STREAM_VERSION));
  if (length !== null) headers.set("Content-Length", String(length));
  if (parsed.isRange && total > 0) headers.set("Content-Range", `bytes ${start}-${end}/${total}`);
  return new Response(stream, { status: parsed.isRange ? 206 : 200, headers });
}
