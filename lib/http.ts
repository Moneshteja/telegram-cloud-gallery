import { NextResponse } from "next/server";
import { AppError, tgErrorText } from "./errors";

export function errorResponse(e: unknown): NextResponse {
  if (e instanceof AppError) {
    return NextResponse.json({ error: e.message, code: e.code }, { status: e.status });
  }
  const message = tgErrorText(e);
  console.error("[api]", e instanceof Error ? e.message : e);
  return NextResponse.json({ error: message }, { status: 500 });
}

export async function readJson(req: Request): Promise<Record<string, unknown>> {
  try {
    const body: unknown = await req.json();
    if (body && typeof body === "object" && !Array.isArray(body)) {
      return body as Record<string, unknown>;
    }
  } catch {
    /* fall through */
  }
  throw new AppError("BAD_REQUEST", "Invalid request body.", 400);
}
