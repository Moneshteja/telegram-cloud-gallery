// Local fake Telegram Bot API for testing the Worker and the web app.
// Not used in production. Run: node web/dev-test/mock-telegram.mjs
import http from "node:http";
import zlib from "node:zlib";

const PORT = Number(process.env.MOCK_TELEGRAM_PORT || 8788);
const TOKEN = "123456789:AA_test_token_abcdefghijklmnopqrstuvwx";

function crc32(buf) {
  let c;
  const table = [];
  for (let n = 0; n < 256; n += 1) {
    c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) crc = table[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function makePng(width, height, rgb) {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * (width * 3 + 1);
    raw[row] = 0;
    for (let x = 0; x < width; x += 1) {
      raw[row + 1 + x * 3] = rgb[0];
      raw[row + 2 + x * 3] = rgb[1];
      raw[row + 3 + x * 3] = rgb[2];
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const photos = {
  photo1: makePng(64, 48, [42, 171, 238]),
  photo2: makePng(48, 64, [245, 158, 11]),
  thumb1: makePng(20, 20, [42, 171, 238]),
  thumb2: makePng(20, 20, [245, 158, 11]),
};
const videoBytes = Buffer.concat([Buffer.from("0000", "hex"), Buffer.from("fake mp4 for local tests ".repeat(50))]);
const files = {
  photo1: { path: "photos/photo1.jpg", bytes: photos.photo1, mime: "image/jpeg" },
  photo2: { path: "photos/photo2.jpg", bytes: photos.photo2, mime: "image/jpeg" },
  thumb1: { path: "thumbs/thumb1.jpg", bytes: photos.thumb1, mime: "image/jpeg" },
  thumb2: { path: "thumbs/thumb2.jpg", bytes: photos.thumb2, mime: "image/jpeg" },
  video1: { path: "videos/video1.mp4", bytes: videoBytes, mime: "video/mp4" },
  vthumb1: { path: "thumbs/vthumb1.jpg", bytes: photos.thumb1, mime: "image/jpeg" },
};

const now = Math.floor(Date.now() / 1000);
let pending = [
  {
    update_id: 1,
    message: {
      message_id: 101,
      date: now - 3600,
      chat: { id: -1001, type: "supergroup", title: "Family Group", username: "family_test" },
      caption: "Hello photo",
      photo: [
        { file_id: "thumb1", width: 90, height: 90, file_size: photos.thumb1.length },
        { file_id: "photo1", width: 800, height: 600, file_size: photos.photo1.length },
      ],
    },
  },
  {
    update_id: 2,
    channel_post: {
      message_id: 7,
      date: now - 7200,
      chat: { id: -1002, type: "channel", title: "My Channel", username: "mychannel_test" },
      caption: "A video",
      video: {
        file_id: "video1",
        width: 640,
        height: 360,
        duration: 12,
        file_size: videoBytes.length,
        mime_type: "video/mp4",
        thumbnail: { file_id: "vthumb1" },
      },
    },
  },
  {
    update_id: 3,
    message: {
      message_id: 102,
      date: now - 3500,
      chat: { id: -1001, type: "supergroup", title: "Family Group", username: "family_test" },
      caption: "A PDF (should be skipped)",
      document: { file_id: "pdf1", file_name: "note.pdf", mime_type: "application/pdf", file_size: 100 },
    },
  },
  {
    update_id: 4,
    message: {
      message_id: 103,
      date: now - 1800,
      chat: { id: -1001, type: "supergroup", title: "Family Group", username: "family_test" },
      caption: "Beach day",
      photo: [
        { file_id: "thumb2", width: 90, height: 90, file_size: photos.thumb2.length },
        { file_id: "photo2", width: 600, height: 800, file_size: photos.photo2.length },
      ],
    },
  },
  {
    update_id: 5,
    message: {
      message_id: 104,
      date: now - 600,
      chat: { id: -1001, type: "supergroup", title: "Family Group", username: "family_test" },
      caption: "Big file",
      photo: [{ file_id: "big1", width: 4000, height: 3000, file_size: 25 * 1024 * 1024 }],
    },
  },
];

function send(res, status, data, headers = {}) {
  const body = Buffer.isBuffer(data) ? data : Buffer.from(typeof data === "string" ? data : JSON.stringify(data));
  res.writeHead(status, { "Content-Length": body.length, ...headers });
  res.end(body);
}

function fail(res, status, description) {
  send(res, status, { ok: false, error_code: status, description }, { "Content-Type": "application/json" });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const path = decodeURIComponent(url.pathname);

  if (req.method !== "POST" && req.method !== "GET") return fail(res, 405, "Method not allowed");

  if (path.startsWith(`/file/bot${TOKEN}/`)) {
    const filePath = path.slice(`/file/bot${TOKEN}/`.length);
    const found = Object.values(files).find((f) => f.path === filePath);
    if (!found) return send(res, 404, { ok: false, error_code: 404, description: "Not Found" }, { "Content-Type": "application/json" });
    return send(res, 200, found.bytes, { "Content-Type": found.mime });
  }
  if (path.startsWith("/file/bot")) return fail(res, 401, "Unauthorized");

  if (!path.startsWith(`/bot${TOKEN}/`)) {
    if (path.startsWith("/bot")) return fail(res, 401, "Unauthorized");
    return fail(res, 404, "Not Found");
  }
  const method = path.slice(`/bot${TOKEN}/`.length);

  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    let body = {};
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {
      return fail(res, 400, "Bad Request: invalid JSON");
    }

    if (method === "getMe") {
      return send(res, 200, {
        ok: true,
        result: { id: 123456789, is_bot: true, first_name: "Test", username: "test_gallery_bot" },
      });
    }
    if (method === "getUpdates") {
      const offset = Number(body.offset || 0);
      pending = pending.filter((u) => u.update_id >= offset);
      return send(res, 200, { ok: true, result: pending.slice(0, 100) });
    }
    if (method === "getFile") {
      const found = files[body.file_id];
      if (!found) return fail(res, 400, "Bad Request: invalid file_id");
      return send(res, 200, {
        ok: true,
        result: { file_id: body.file_id, file_size: found.bytes.length, file_path: found.path },
      });
    }
    return fail(res, 404, "Not Found");
  });
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`mock Telegram listening on http://127.0.0.1:${PORT}`);
});
