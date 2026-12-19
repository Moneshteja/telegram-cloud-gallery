import { NextResponse } from "next/server";
import { errorResponse, readJson } from "@/lib/http";
import { completeCode } from "@/lib/telegram";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  try {
    const body = await readJson(req);
    const result = await completeCode(body.flowId, body.code);
    return NextResponse.json(result);
  } catch (e) {
    return errorResponse(e);
  }
}
