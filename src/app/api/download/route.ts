import fs from "node:fs";
import { Readable } from "node:stream";
import { NextResponse } from "next/server";
import {
  getPreparedDownload,
  normalizeDownloadUrl,
  normalizeQuality,
  runVideoDownload,
  touchAfterDownload,
} from "@/lib/downloader";
import type { DownloadStreamEvent } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

interface DownloadRequestBody {
  url?: string;
  quality?: string;
}

function buildContentDisposition(fileName: string): string {
  const asciiFallback =
    fileName
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^\x20-\x7e]/g, "_")
      .replace(/["\\]/g, "_")
      .trim() || "video.mp4";
  const encoded = encodeURIComponent(fileName).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

export async function POST(req: Request) {
  let body: DownloadRequestBody;
  try {
    body = (await req.json()) as DownloadRequestBody;
  } catch {
    return NextResponse.json({ error: "Dữ liệu yêu cầu không hợp lệ." }, { status: 400 });
  }

  const validated = normalizeDownloadUrl(String(body.url ?? ""));
  if ("error" in validated) {
    return NextResponse.json({ error: validated.error }, { status: 400 });
  }

  const quality = normalizeQuality(body.quality);
  const encoder = new TextEncoder();

  const stream = new ReadableStream({
    async start(controller) {
      let closed = false;
      const safeEnqueue = (text: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          closed = true;
        }
      };

      const send = (event: DownloadStreamEvent) => {
        safeEnqueue(`data: ${JSON.stringify(event)}\n\n`);
      };

      // Keepalive mỗi 8s để Render / Cloudflare / Nginx không ngắt kết nối SSE khi đang ghép ffmpeg
      const heartbeat = setInterval(() => {
        safeEnqueue(": keepalive\n\n");
      }, 8_000);

      try {
        await runVideoDownload(validated.url, quality, send, req.signal);
      } catch (err) {
        send({
          type: "error",
          error: err instanceof Error ? err.message : "Đã xảy ra lỗi khi tải video.",
        });
      } finally {
        clearInterval(heartbeat);
        if (!closed) {
          closed = true;
          try {
            controller.close();
          } catch {
            // ignore
          }
        }
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}

export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const token = (searchParams.get("token") ?? "").trim();
  if (!token) {
    return NextResponse.json({ error: "Thiếu mã tải xuống." }, { status: 400 });
  }

  const entry = getPreparedDownload(token);
  if (!entry) {
    return NextResponse.json(
      { error: "Link tải đã hết hạn hoặc file đã được dọn dẹp. Hãy bấm tải lại." },
      { status: 404 }
    );
  }

  try {
    const stat = fs.statSync(entry.filePath);
    const totalSize = stat.size;
    const rangeHeader = req.headers.get("range");
    const commonHeaders: Record<string, string> = {
      "Content-Type": entry.mimeType,
      "Content-Disposition": buildContentDisposition(entry.fileName),
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    };

    if (rangeHeader) {
      const m = rangeHeader.match(/bytes=(\d*)-(\d*)/i);
      if (m) {
        const start = m[1] ? Math.min(totalSize - 1, Number(m[1])) : 0;
        const end = m[2] ? Math.min(totalSize - 1, Number(m[2])) : totalSize - 1;
        if (Number.isFinite(start) && Number.isFinite(end) && start <= end && totalSize > 0) {
          const chunkSize = end - start + 1;
          const nodeStream = fs.createReadStream(entry.filePath, { start, end });
          nodeStream.once("close", () => touchAfterDownload(token));
          const webStream = Readable.toWeb(nodeStream) as ReadableStream;
          return new Response(webStream, {
            status: 206,
            headers: {
              ...commonHeaders,
              "Content-Range": `bytes ${start}-${end}/${totalSize}`,
              "Content-Length": String(chunkSize),
            },
          });
        }
      }
    }

    const nodeStream = fs.createReadStream(entry.filePath);
    nodeStream.once("close", () => {
      touchAfterDownload(token);
    });

    const webStream = Readable.toWeb(nodeStream) as ReadableStream;

    return new Response(webStream, {
      status: 200,
      headers: {
        ...commonHeaders,
        "Content-Length": String(totalSize),
      },
    });
  } catch {
    return NextResponse.json({ error: "Không thể đọc file video để truyền tải." }, { status: 500 });
  }
}

export async function HEAD(req: Request) {
  const { searchParams } = new URL(req.url);
  const token = (searchParams.get("token") ?? "").trim();
  const entry = token ? getPreparedDownload(token) : null;
  if (!entry) {
    return new Response(null, { status: 404 });
  }
  try {
    const stat = fs.statSync(entry.filePath);
    return new Response(null, {
      status: 200,
      headers: {
        "Content-Type": entry.mimeType,
        "Content-Length": String(stat.size),
        "Content-Disposition": buildContentDisposition(entry.fileName),
        "Accept-Ranges": "bytes",
        "Cache-Control": "no-store",
      },
    });
  } catch {
    return new Response(null, { status: 500 });
  }
}
