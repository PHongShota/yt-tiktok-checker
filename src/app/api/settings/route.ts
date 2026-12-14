import { NextResponse } from "next/server";
import { resetExhaustedApifyTokens } from "@/lib/apify";
import { getPublicSettings, saveSettingsToEnvLocal } from "@/lib/env";
import type { AppSettingsInput } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const settings = getPublicSettings();
    return NextResponse.json(settings);
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Không thể đọc cấu hình.";
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}

export async function POST(req: Request) {
  try {
    const body = (await req.json()) as AppSettingsInput;
    const updated = saveSettingsToEnvLocal(body);
    resetExhaustedApifyTokens();
    return NextResponse.json(updated);
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Không thể lưu cấu hình vào .env.local.";
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
