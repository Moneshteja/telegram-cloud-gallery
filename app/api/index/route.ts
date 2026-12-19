import { NextResponse } from "next/server";
import { getSelectedChat } from "@/lib/db";
import { AppError } from "@/lib/errors";
import { errorResponse, readJson } from "@/lib/http";
import { getIndexStatus, startIndexing } from "@/lib/indexer";

export const dynamic = "force-dynamic";

export async function GET() {
  return NextResponse.json(getIndexStatus());
}

export async function POST(req: Request) {
  try {
    let mode: "sync" | "full" = "sync";
    try {
      const body = await readJson(req);
      if (body.mode === "full") mode = "full";
    } catch {
      /* empty body means sync */
    }
    const chat = getSelectedChat();
    if (!chat) throw new AppError("NO_CHAT", "Choose a chat first.", 400);
    const status = await startIndexing(chat.id, mode);
    return NextResponse.json(status);
  } catch (e) {
    return errorResponse(e);
  }
}
