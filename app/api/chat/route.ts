import { NextResponse } from "next/server";
import { deleteSetting, setSetting } from "@/lib/db";
import { AppError } from "@/lib/errors";
import { errorResponse, readJson } from "@/lib/http";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  try {
    const body = await readJson(req);
    if (body.chatId === null || body.chatId === undefined || body.chatId === "") {
      deleteSetting("chat");
      return NextResponse.json({ chat: null });
    }
    const chatId = String(body.chatId);
    if (!/^-?\d+$/.test(chatId)) {
      throw new AppError("BAD_CHAT", "Choose a chat from the list.", 400);
    }
    const title = String(body.title ?? "Telegram chat").slice(0, 200);
    const chat = { id: chatId, title };
    setSetting("chat", JSON.stringify(chat));
    return NextResponse.json({ chat });
  } catch (e) {
    return errorResponse(e);
  }
}
