import { NextRequest, NextResponse } from "next/server";
import { fetchYouTubeTopComments } from "@/lib/comments";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json().catch(() => ({}))) as {
      url?: string;
      limit?: number;
      forceRefresh?: boolean;
      title?: string;
    };

    const url = String(body.url || "").trim();
    if (!url) {
      return NextResponse.json({ error: "Thiếu đường link YouTube." }, { status: 400 });
    }

    const data = await fetchYouTubeTopComments(url, {
      limit: body.limit,
      forceRefresh: Boolean(body.forceRefresh),
      fallbackTitle: body.title,
    });

    return NextResponse.json({ ok: true, ...data });
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Không thể xuất Top Comments cho video này.";
    return NextResponse.json({ ok: false, error: message }, { status: 500 });
  }
}

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const url = String(searchParams.get("url") || "").trim();
    const limit = Number(searchParams.get("limit")) || 200;
    const forceRefresh = searchParams.get("refresh") === "1";

    if (!url) {
      return NextResponse.json({ error: "Thiếu tham số url." }, { status: 400 });
    }

    const data = await fetchYouTubeTopComments(url, { limit, forceRefresh });
    const format = searchParams.get("format") || "txt";

    if (format === "json") {
      return NextResponse.json({ ok: true, ...data });
    }

    return new NextResponse(data.plainText, {
      status: 200,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Content-Disposition": `attachment; filename="${data.fileName}"`,
        "Cache-Control": "no-store",
      },
    });
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Không thể xuất file Top Comments.";
    return NextResponse.json({ ok: false, error: message }, { status: 500 });
  }
}
