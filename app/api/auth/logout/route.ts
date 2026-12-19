import { NextResponse } from "next/server";
import { errorResponse } from "@/lib/http";
import { logout } from "@/lib/telegram";

export const dynamic = "force-dynamic";

export async function POST() {
  try {
    await logout();
    return NextResponse.json({ ok: true });
  } catch (e) {
    return errorResponse(e);
  }
}
