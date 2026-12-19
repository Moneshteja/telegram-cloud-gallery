import { NextResponse } from "next/server";
import { errorResponse } from "@/lib/http";
import { listChats } from "@/lib/telegram";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const chats = await listChats();
    return NextResponse.json({ chats });
  } catch (e) {
    return errorResponse(e);
  }
}
