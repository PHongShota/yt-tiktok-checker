import { NextResponse } from "next/server";
import { normalizeDownloadUrl, resolveVideoInfo } from "@/lib/downloader";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

interface InfoRequestBody {
  url?: string;
  forceRefresh?: boolean;
}

export async function POST(req: Request) {
  let body: InfoRequestBody;
  try {
    body = (await req.json()) as InfoRequestBody;
  } catch {
    return NextResponse.json({ error: "Dữ liệu yêu cầu không hợp lệ." }, { status: 400 });
  }

  const validated = normalizeDownloadUrl(String(body.url ?? ""));
  if ("error" in validated) {
    return NextResponse.json({ error: validated.error }, { status: 400 });
  }

  try {
    const info = await resolveVideoInfo(validated.url, Boolean(body.forceRefresh), req.signal);
    return NextResponse.json(info, {
      status: 200,
      headers: {
        "Cache-Control": "no-store",
      },
    });
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Không thể phân tích đường link video này.";
    return NextResponse.json({ error: message }, { status: 422 });
  }
}
