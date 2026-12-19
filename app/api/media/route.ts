import { NextRequest, NextResponse } from "next/server";
import type { MediaRow } from "@/lib/db";
import { db, getSelectedChat } from "@/lib/db";
import { AppError } from "@/lib/errors";
import { errorResponse } from "@/lib/http";
import { decodeCursor, encodeCursor, escapeLike, toMediaItem } from "@/lib/media";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  try {
    const chat = getSelectedChat();
    if (!chat) throw new AppError("NO_CHAT", "Choose a chat first.", 400);

    const sp = req.nextUrl.searchParams;
    const kind = sp.get("kind");
    const fromRaw = sp.get("from");
    const toRaw = sp.get("to");
    const q = (sp.get("q") || "").trim();
    const cursorRaw = sp.get("cursor");
    const requestedLimit = Number(sp.get("limit"));
    const limit = Math.min(Math.max(Number.isFinite(requestedLimit) && requestedLimit > 0 ? Math.floor(requestedLimit) : 60, 1), 200);

    const where: string[] = ["chat_id = ?"];
    const params: Array<string | number> = [chat.id];

    if (kind === "photo" || kind === "video") {
      where.push("kind = ?");
      params.push(kind);
    }

    if (fromRaw) {
      const from = Number(fromRaw);
      if (Number.isFinite(from)) {
        where.push("date >= ?");
        params.push(Math.floor(from));
      }
    }
    if (toRaw) {
      const to = Number(toRaw);
      if (Number.isFinite(to)) {
        where.push("date <= ?");
        params.push(Math.floor(to));
      }
    }

    if (q) {
      where.push("caption LIKE ? ESCAPE '\\'");
      params.push(`%${escapeLike(q)}%`);
    }

    if (cursorRaw) {
      const cursor = decodeCursor(cursorRaw);
      if (cursor) {
        where.push("(date < ? OR (date = ? AND id < ?))");
        params.push(cursor[0], cursor[0], cursor[1]);
      }
    }

    const sql = `SELECT * FROM media WHERE ${where.join(" AND ")} ORDER BY date DESC, id DESC LIMIT ?`;
    const rows = db.prepare(sql).all(...params, limit + 1) as MediaRow[];
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const last = page[page.length - 1];
    const nextCursor = hasMore && last ? encodeCursor(last.date, last.id) : null;

    return NextResponse.json({ items: page.map(toMediaItem), nextCursor });
  } catch (e) {
    return errorResponse(e);
  }
}
