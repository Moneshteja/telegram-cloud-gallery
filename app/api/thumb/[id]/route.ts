import fs from "node:fs";
import { NextResponse } from "next/server";
import type { MediaRow } from "@/lib/db";
import { db } from "@/lib/db";
import { ensureThumb } from "@/lib/files";

export const dynamic = "force-dynamic";

export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id: idRaw } = await ctx.params;
  const id = Number(idRaw);
  if (!Number.isInteger(id) || id <= 0) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  const row = db.prepare("SELECT * FROM media WHERE id = ?").get(id) as MediaRow | undefined;
  if (!row) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  try {
    const file = await ensureThumb(row);
    if (!file) return NextResponse.json({ error: "Preview is not available" }, { status: 404 });
    const data = fs.readFileSync(file);
    return new Response(new Uint8Array(data), {
      status: 200,
      headers: {
        "Content-Type": "image/jpeg",
        "Content-Length": String(data.length),
        "Cache-Control": "private, max-age=86400",
      },
    });
  } catch (e) {
    console.error("[thumb route]", e instanceof Error ? e.message : e);
    return NextResponse.json({ error: "Preview is not available" }, { status: 404 });
  }
}
