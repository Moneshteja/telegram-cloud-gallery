import { NextResponse } from "next/server";
import { errorResponse, readJson } from "@/lib/http";
import { completePassword } from "@/lib/telegram";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  try {
    const body = await readJson(req);
    const result = await completePassword(body.flowId, body.password);
    return NextResponse.json(result);
  } catch (e) {
    return errorResponse(e);
  }
}
