import { NextRequest, NextResponse } from "next/server";
import { db, getSelectedChat } from "@/lib/db";
import { errorResponse } from "@/lib/http";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  try {
    const chat = getSelectedChat();
    if (!chat) return NextResponse.json({ years: [] });

    // Group by the browser's local calendar year (tz = minutes behind UTC, as from Date#getTimezoneOffset).
    const tzRaw = Number(req.nextUrl.searchParams.get("tz"));
    const offset = Number.isFinite(tzRaw) ? Math.min(Math.max(Math.trunc(tzRaw), -840), 840) : 0;
    const shift = -offset;
    const modifier = `${shift >= 0 ? "+" : ""}${shift} minutes`;

    const rows = db
      .prepare(
        "SELECT strftime('%Y', date, 'unixepoch', ?) AS year, COUNT(*) AS count FROM media WHERE chat_id = ? GROUP BY year ORDER BY year DESC",
      )
      .all(modifier, chat.id) as Array<{ year: string | null; count: number }>;
    const years = rows.filter((r) => r.year).map((r) => ({ year: String(r.year), count: r.count }));
    return NextResponse.json({ years });
  } catch (e) {
    return errorResponse(e);
  }
}
