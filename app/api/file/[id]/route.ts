import fs from "node:fs";
import { Readable } from "node:stream";
import { NextRequest, NextResponse } from "next/server";
import type { MediaRow } from "@/lib/db";
import { db } from "@/lib/db";
import { AppError, tgErrorText } from "@/lib/errors";
import { ensureFile, extFor } from "@/lib/files";

export const dynamic = "force-dynamic";

function contentDisposition(kind: "inline" | "attachment", name: string): string {
  const ascii = name.replace(/[^\x20-\x7E]/g, "_").replace(/["\\\r\n]/g, "_") || "file";
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id: idRaw } = await ctx.params;
  const id = Number(idRaw);
  if (!Number.isInteger(id) || id <= 0) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  const row = db.prepare("SELECT * FROM media WHERE id = ?").get(id) as MediaRow | undefined;
  if (!row) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  let file: string;
  try {
    file = await ensureFile(row);
  } catch (e) {
    if (e instanceof AppError) {
      return NextResponse.json({ error: e.message, code: e.code }, { status: e.status });
    }
    console.error("[file route]", e instanceof Error ? e.message : e);
    return NextResponse.json({ error: tgErrorText(e) }, { status: 502 });
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    return NextResponse.json({ error: "File is not available" }, { status: 404 });
  }

  const total = stat.size;
  const download = req.nextUrl.searchParams.get("dl") === "1";
  const name = row.file_name || `${row.kind}-${row.message_id}${extFor(row)}`;
  const type = row.mime || (row.kind === "photo" ? "image/jpeg" : "video/mp4");

  const headers: Record<string, string> = {
    "Content-Type": type,
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, max-age=604800",
    "Content-Disposition": contentDisposition(download ? "attachment" : "inline", name),
  };

  const range = req.headers.get("range");
  let start = 0;
  let end = total - 1;
  let status = 200;

  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (m && (m[1] !== "" || m[2] !== "")) {
      if (m[1] === "") {
        const suffix = Number(m[2]);
        start = Math.max(0, total - suffix);
      } else {
        start = Number(m[1]);
        if (m[2] !== "") end = Math.min(Number(m[2]), total - 1);
      }
      if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= total) {
        return new Response(null, {
          status: 416,
          headers: { "Content-Range": `bytes */${total}` },
        });
      }
      status = 206;
      headers["Content-Range"] = `bytes ${start}-${end}/${total}`;
    }
  }

  headers["Content-Length"] = String(end - start + 1);

  const stream = fs.createReadStream(file, start === 0 && end === total - 1 && status === 200 ? undefined : { start, end });
  return new Response(Readable.toWeb(stream) as unknown as ReadableStream, { status, headers });
}
