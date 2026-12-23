import { NextResponse } from "next/server";
import { getResolvedSession, guessMimeType } from "@/lib/downloader";
import {
  buildContentDisposition,
  createDirectProxyResponse,
  createFfmpegPipeResponse,
} from "@/lib/streamProxy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const sessionId = (searchParams.get("session") ?? "").trim();
  const formatId = (searchParams.get("format") ?? "").trim();

  if (!sessionId || !formatId) {
    return NextResponse.json({ error: "Thiếu mã phiên hoặc định dạng tải." }, { status: 400 });
  }

  const session = getResolvedSession(sessionId);
  if (!session) {
    return NextResponse.json(
      { error: "Phiên tải đã hết hạn (sau 15 phút). Hãy bấm phân tích lại đường link." },
      { status: 404 }
    );
  }

  const fmt = session.formats.find((f) => f.id === formatId);
  if (!fmt) {
    return NextResponse.json({ error: "Không tìm thấy định dạng tải yêu cầu." }, { status: 404 });
  }

  const mimeType = guessMimeType(fmt.ext);

  try {
    if (fmt.mode === "ffmpeg_pipe") {
      return await createFfmpegPipeResponse({
        videoUrl: fmt.videoUrl,
        audioUrl: fmt.audioUrl,
        videoIsHls: fmt.videoIsHls,
        audioIsHls: fmt.audioIsHls,
        videoFallbackUrl: fmt.videoFallbackUrl,
        audioFallbackUrl: fmt.audioFallbackUrl,
        videoHeaders: fmt.headers,
        audioHeaders: fmt.audioHeaders ?? fmt.headers,
        fileName: fmt.fileName,
        mimeType,
        signal: req.signal,
      });
    }

    try {
      return await createDirectProxyResponse({
        url: fmt.videoUrl,
        headers: fmt.headers,
        fileName: fmt.fileName,
        mimeType,
        rangeHeader: req.headers.get("range"),
        signal: req.signal,
      });
    } catch (directErr) {
      if (!req.signal.aborted && fmt.audioFallbackUrl) {
        return await createFfmpegPipeResponse({
          videoUrl: fmt.audioFallbackUrl,
          audioUrl: null,
          videoIsHls: true,
          audioIsHls: true,
          videoHeaders: fmt.headers,
          fileName: fmt.fileName,
          mimeType,
          signal: req.signal,
        });
      }
      throw directErr;
    }
  } catch (err) {
    if (req.signal.aborted) {
      return new Response(null, { status: 499 });
    }
    const msg = err instanceof Error ? err.message : "Không thể truyền luồng video trực tiếp.";
    return NextResponse.json({ error: msg }, { status: 502 });
  }
}

export async function HEAD(req: Request) {
  const { searchParams } = new URL(req.url);
  const sessionId = (searchParams.get("session") ?? "").trim();
  const formatId = (searchParams.get("format") ?? "").trim();
  const session = sessionId ? getResolvedSession(sessionId) : null;
  const fmt = session?.formats.find((f) => f.id === formatId);
  if (!fmt) {
    return new Response(null, { status: 404 });
  }

  const headers: Record<string, string> = {
    "Content-Type": guessMimeType(fmt.ext),
    "Content-Disposition": buildContentDisposition(fmt.fileName),
    "Cache-Control": "no-store",
  };
  if (fmt.mode === "direct_proxy") {
    headers["Accept-Ranges"] = "bytes";
    if (fmt.fileSize > 0) {
      headers["Content-Length"] = String(fmt.fileSize);
    }
  }
  return new Response(null, { status: 200, headers });
}
