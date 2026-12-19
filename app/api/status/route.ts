import { NextResponse } from "next/server";
import { db, getSelectedChat, getSyncState } from "@/lib/db";
import { getIndexStatus } from "@/lib/indexer";
import { getConnectionInfo } from "@/lib/telegram";

export const dynamic = "force-dynamic";

export async function GET() {
  const conn = await getConnectionInfo();
  const chat = conn.connected ? getSelectedChat() : null;
  const index = getIndexStatus();

  let totals = { total: 0, photos: 0, videos: 0 };
  let indexed = false;
  if (chat) {
    const row = db
      .prepare(
        "SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN kind = 'photo' THEN 1 ELSE 0 END), 0) AS photos, COALESCE(SUM(CASE WHEN kind = 'video' THEN 1 ELSE 0 END), 0) AS videos FROM media WHERE chat_id = ?",
      )
      .get(chat.id) as { total: number; photos: number; videos: number };
    totals = { total: row.total, photos: row.photos, videos: row.videos };
    indexed = Boolean(getSyncState()[chat.id]);
  }

  return NextResponse.json({
    connected: conn.connected,
    user: conn.connected ? conn.user : null,
    error: conn.error ?? null,
    chat,
    index,
    indexed,
    totals,
  });
}
