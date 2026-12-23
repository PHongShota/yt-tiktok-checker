import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36";

const IS_RENDER = Boolean(process.env.RENDER || process.env.RENDER_EXTERNAL_URL);

const CHUNK_SIZE = (IS_RENDER ? 1536 : 2048) * 1024; // 2MB/chunk local (1.5MB Render) -> max băng thông cáp quang
const VIDEO_CONCURRENCY = IS_RENDER ? 6 : 12;        // 12 kết nối song song local -> vượt throttle YouTube tối đa
const AUDIO_CONCURRENCY = IS_RENDER ? 3 : 6;
const HLS_VIDEO_PREFETCH = IS_RENDER ? 5 : 10;       // Cửa sổ prefetch HLS song song vừa ngưỡng không chạm 401 YouTube
const HLS_AUDIO_PREFETCH = IS_RENDER ? 3 : 6;

export function buildContentDisposition(fileName: string): string {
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

export function findFfmpegExecutable(): string | null {
  const envPath = (process.env.FFMPEG_PATH ?? "").trim();
  if (envPath) {
    if (fs.existsSync(envPath) && fs.statSync(envPath).isFile()) {
      return envPath;
    }
    const candidate = path.join(envPath, process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg");
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  const repoRoot = process.cwd();
  if (process.platform === "win32") {
    const localApp = process.env.LOCALAPPDATA ?? "";
    const userProfile = process.env.USERPROFILE ?? "";
    const candidates = [
      path.join(repoRoot, "bin", "ffmpeg.exe"),
      "C:\\ffmpeg\\bin\\ffmpeg.exe",
      "C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe",
      localApp ? path.join(localApp, "Microsoft", "WinGet", "Links", "ffmpeg.exe") : "",
      userProfile ? path.join(userProfile, "Documents", "TikTok_Tool_Pro", "ffmpeg.exe") : "",
      userProfile ? path.join(userProfile, "Documents", "Download Video Youtube", "ffmpeg.exe") : "",
      path.join(repoRoot, "..", "PhongCut", "bin", "ffmpeg.exe"),
    ];
    for (const c of candidates) {
      if (c && fs.existsSync(c)) {
        return c;
      }
    }
    return null;
  }

  for (const c of [path.join(repoRoot, "bin", "ffmpeg"), "/usr/bin/ffmpeg", "/usr/local/bin/ffmpeg"]) {
    if (fs.existsSync(c)) {
      return c;
    }
  }
  return null;
}

function sanitizeUpstreamHeaders(raw?: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  if (raw) {
    for (const [k, v] of Object.entries(raw)) {
      if (!v) continue;
      const lower = k.toLowerCase();
      if (lower === "host" || lower === "content-length" || lower === "accept-encoding" || lower === "range") {
        continue;
      }
      out[k] = v;
    }
  }
  if (!Object.keys(out).some((k) => k.toLowerCase() === "user-agent")) {
    out["User-Agent"] = DEFAULT_USER_AGENT;
  }
  return out;
}

function parseContentRangeTotal(contentRange: string | null): number | null {
  if (!contentRange) return null;
  const m = contentRange.match(/bytes\s+\d+-\d+\/(\d+)/i);
  if (!m) return null;
  const total = Number(m[1]);
  return Number.isFinite(total) && total > 0 ? total : null;
}

async function fetchRangeBufferWithRetry(
  url: string,
  headers: Record<string, string>,
  start: number,
  end: number,
  signal: AbortSignal,
  retries = 2
): Promise<Uint8Array> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (signal.aborted) {
      throw new Error("Aborted");
    }
    try {
      const res = await fetch(url, {
        headers: {
          ...headers,
          Range: `bytes=${start}-${end}`,
        },
        signal,
        redirect: "follow",
      });
      if (!res.ok && res.status !== 206) {
        throw new Error(`HTTP ${res.status}`);
      }
      const ab = await res.arrayBuffer();
      return new Uint8Array(ab);
    } catch (err) {
      lastErr = err;
      if (signal.aborted || attempt === retries) {
        throw lastErr;
      }
      await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
    }
  }
  throw lastErr ?? new Error("Chunk fetch failed");
}

/**
 * Tạo Web ReadableStream tải song song theo cửa sổ trượt (4 kết nối x 2MB) từ một URL CDN.
 * Chunks đầu tiên đã được tải sẵn trong probe sẽ được trả ra ngay lập tức (0ms trễ).
 */
function createParallelChunkStream(
  url: string,
  headers: Record<string, string>,
  firstChunk: Uint8Array,
  startOffset: number,
  totalSize: number,
  concurrency: number,
  outerSignal?: AbortSignal
): ReadableStream<Uint8Array> {
  const internalAbort = new AbortController();
  const onOuterAbort = () => internalAbort.abort();
  outerSignal?.addEventListener("abort", onOuterAbort);

  const ranges: Array<{ start: number; end: number }> = [];
  let cursor = startOffset + firstChunk.byteLength;
  while (cursor < totalSize) {
    const end = Math.min(totalSize - 1, cursor + CHUNK_SIZE - 1);
    ranges.push({ start: cursor, end });
    cursor = end + 1;
  }

  let sentFirst = false;
  let nextToSchedule = 0;
  let nextToEmit = 0;
  const inflight = new Map<number, Promise<Uint8Array>>();

  const fillWindow = () => {
    while (
      !internalAbort.signal.aborted &&
      nextToSchedule < ranges.length &&
      inflight.size < concurrency
    ) {
      const idx = nextToSchedule++;
      const r = ranges[idx];
      const p = fetchRangeBufferWithRetry(url, headers, r.start, r.end, internalAbort.signal);
      // Tránh unhandled rejection nếu stream bị hủy giữa chừng
      p.catch(() => {});
      inflight.set(idx, p);
    }
  };

  return new ReadableStream<Uint8Array>({
    start() {
      fillWindow();
    },
    async pull(controller) {
      if (!sentFirst) {
        sentFirst = true;
        if (firstChunk.byteLength > 0) {
          controller.enqueue(firstChunk);
          fillWindow();
          return;
        }
      }

      if (nextToEmit >= ranges.length) {
        outerSignal?.removeEventListener("abort", onOuterAbort);
        controller.close();
        return;
      }

      fillWindow();
      const idx = nextToEmit++;
      const promise = inflight.get(idx);
      if (!promise) {
        outerSignal?.removeEventListener("abort", onOuterAbort);
        controller.close();
        return;
      }

      try {
        const buf = await promise;
        inflight.delete(idx);
        fillWindow();
        controller.enqueue(buf);
        if (nextToEmit >= ranges.length) {
          outerSignal?.removeEventListener("abort", onOuterAbort);
          controller.close();
        }
      } catch (err) {
        inflight.clear();
        internalAbort.abort();
        outerSignal?.removeEventListener("abort", onOuterAbort);
        if (!outerSignal?.aborted) {
          controller.error(err);
        }
      }
    },
    cancel() {
      internalAbort.abort();
      inflight.clear();
      outerSignal?.removeEventListener("abort", onOuterAbort);
    },
  });
}

/**
 * Stream trực tiếp file đơn (Progressive MP4, TikTok HD, Audio M4A) từ CDN về trình duyệt.
 * - Nếu trình duyệt / IDM gửi Range -> chuyển tiếp trực tiếp 206 Partial Content.
 * - Nếu tải toàn file (Chrome mặc định) -> tự động nâng cấp lên tải song song 4 chunk (4x tốc độ, 0 MB đĩa).
 */
export async function createDirectProxyResponse(params: {
  url: string;
  headers?: Record<string, string>;
  fileName: string;
  mimeType: string;
  rangeHeader: string | null;
  signal?: AbortSignal;
}): Promise<Response> {
  const upstreamHeaders = sanitizeUpstreamHeaders(params.headers);
  const commonHeaders: Record<string, string> = {
    "Content-Type": params.mimeType,
    "Content-Disposition": buildContentDisposition(params.fileName),
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Accel-Buffering": "no",
  };

  // Trường hợp trình duyệt / IDM yêu cầu Range cụ thể -> passthrough trực tiếp
  if (params.rangeHeader) {
    const res = await fetch(params.url, {
      headers: { ...upstreamHeaders, Range: params.rangeHeader },
      signal: params.signal,
      redirect: "follow",
    });
    if (!res.ok && res.status !== 206) {
      throw new Error(`Nguồn video trả về mã HTTP ${res.status}`);
    }
    const respHeaders: Record<string, string> = { ...commonHeaders };
    const cr = res.headers.get("content-range");
    const cl = res.headers.get("content-length");
    if (cr) respHeaders["Content-Range"] = cr;
    if (cl) respHeaders["Content-Length"] = cl;
    return new Response(res.body, {
      status: res.status,
      headers: respHeaders,
    });
  }

  // Tải toàn file: mở chunk đầu tiên (0..2MB-1) để vừa có dữ liệu trả ngay, vừa kiểm tra hỗ trợ Range song song
  const firstRes = await fetch(params.url, {
    headers: {
      ...upstreamHeaders,
      Range: `bytes=0-${CHUNK_SIZE - 1}`,
    },
    signal: params.signal,
    redirect: "follow",
  });

  if (!firstRes.ok && firstRes.status !== 206) {
    // Fallback không gửi Range nếu server nguồn từ chối Range header
    const plainRes = await fetch(params.url, {
      headers: upstreamHeaders,
      signal: params.signal,
      redirect: "follow",
    });
    if (!plainRes.ok) {
      throw new Error(`Nguồn video trả về mã HTTP ${plainRes.status}`);
    }
    const cl = plainRes.headers.get("content-length");
    if (cl) commonHeaders["Content-Length"] = cl;
    return new Response(plainRes.body, { status: 200, headers: commonHeaders });
  }

  // Nếu nguồn trả 206 + tổng dung lượng > CHUNK_SIZE -> dùng luồng tải song song 4 chunk!
  if (firstRes.status === 206) {
    const totalSize = parseContentRangeTotal(firstRes.headers.get("content-range"));
    const firstBuf = new Uint8Array(await firstRes.arrayBuffer());

    if (totalSize && totalSize > firstBuf.byteLength) {
      commonHeaders["Content-Length"] = String(totalSize);
      const stream = createParallelChunkStream(
        params.url,
        upstreamHeaders,
        firstBuf,
        0,
        totalSize,
        VIDEO_CONCURRENCY,
        params.signal
      );
      return new Response(stream, { status: 200, headers: commonHeaders });
    }

    // File nhỏ hơn 1 chunk -> trả thẳng luôn!
    commonHeaders["Content-Length"] = String(firstBuf.byteLength);
    return new Response(firstBuf, { status: 200, headers: commonHeaders });
  }

  // Nguồn trả 200 (không chia Range) -> pipe thẳng stream
  const cl = firstRes.headers.get("content-length");
  if (cl) commonHeaders["Content-Length"] = cl;
  return new Response(firstRes.body, { status: 200, headers: commonHeaders });
}

interface LoopbackSource {
  url: string;
  headers: Record<string, string>;
  concurrency: number;
}

interface HlsPrefetchPool {
  playlistText: string;
  segments: string[];
  getSegment: (idx: number) => Promise<Uint8Array>;
  clear: () => void;
}

interface HlsRatePacer {
  pace: () => Promise<void>;
  onRateLimited: (attempt: number) => void;
}

function createHlsRatePacer(initialGapMs: number): HlsRatePacer {
  let nextSlotMs = Date.now();
  let minGapMs = initialGapMs;
  let rateLimitUntil = 0;

  return {
    async pace() {
      const now = Date.now();
      const target = Math.max(now, nextSlotMs, rateLimitUntil);
      nextSlotMs = target + minGapMs;
      const wait = target - now;
      if (wait > 0) {
        await new Promise((r) => setTimeout(r, wait));
      }
    },
    onRateLimited(attempt: number) {
      minGapMs = Math.min(180, minGapMs + 20);
      const backoff = Math.min(3500, 600 * (attempt + 1));
      rateLimitUntil = Math.max(rateLimitUntil, Date.now() + backoff);
    },
  };
}

async function fetchUrlBufferWithRetry(
  url: string,
  headers: Record<string, string>,
  signal: AbortSignal,
  pacer: HlsRatePacer,
  retries = 7
): Promise<Uint8Array> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (signal.aborted) throw new Error("Aborted");
    try {
      await pacer.pace();
      if (signal.aborted) throw new Error("Aborted");
      const res = await fetch(url, {
        headers,
        signal,
        redirect: "follow",
      });
      if (res.ok) {
        return new Uint8Array(await res.arrayBuffer());
      }
      if (res.status === 401 || res.status === 429 || res.status === 503) {
        pacer.onRateLimited(attempt);
        lastErr = new Error(`HTTP ${res.status}`);
        if (attempt === retries) throw lastErr;
        continue;
      }
      throw new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastErr = err;
      if (signal.aborted || attempt === retries) throw lastErr;
      await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
    }
  }
  throw lastErr ?? new Error("Segment fetch failed");
}

/**
 * Tạo bộ Prefetch HLS đa luồng có bộ điều nhịp (Token-Bucket Pacer) chống lỗi 401 YouTube:
 * - Đọc file .m3u8 gốc của YouTube 1 lần, viết lại các URL segment trỏ về localhost (127.0.0.1).
 * - Tải song song có điều nhịp để đạt tốc độ cao (~8-15 MB/s) mà KHÔNG bị YouTube cắt 401 giữa chừng!
 * - Xóa ngay buffer của segment vừa gửi xong để giữ RAM luôn gọn nhẹ (<25MB).
 */
async function createHlsPrefetchPool(
  playlistUrl: string,
  headers: Record<string, string>,
  localBasePrefix: string,
  concurrency: number,
  pacer: HlsRatePacer,
  signal: AbortSignal
): Promise<HlsPrefetchPool | null> {
  const res = await fetch(playlistUrl, {
    headers,
    signal,
    redirect: "follow",
  });
  if (!res.ok) {
    throw new Error(`Không tải được playlist HLS (HTTP ${res.status})`);
  }
  const rawText = await res.text();
  const lines = rawText.split(/\r?\n/);

  // Nếu là master playlist (chứa #EXT-X-STREAM-INF) thì không rewrite, để FFmpeg tự đọc
  if (lines.some((l) => l.trim().startsWith("#EXT-X-STREAM-INF"))) {
    return null;
  }

  const segments: string[] = [];
  const rewrittenLines: string[] = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      rewrittenLines.push(rawLine);
      continue;
    }
    if (line.startsWith("#")) {
      // Rewrite URI trong #EXT-X-MAP hoặc #EXT-X-KEY nếu có (đảm bảo URL tuyệt đối)
      if (line.startsWith("#EXT-X-MAP:") && line.includes('URI="')) {
        const replaced = line.replace(/URI="([^"]+)"/, (_m, uri: string) => {
          try {
            return `URI="${new URL(uri, playlistUrl).toString()}"`;
          } catch {
            return `URI="${uri}"`;
          }
        });
        rewrittenLines.push(replaced);
      } else {
        rewrittenLines.push(rawLine);
      }
      continue;
    }

    let absUrl = line;
    try {
      absUrl = new URL(line, playlistUrl).toString();
    } catch {
      // keep raw
    }
    const idx = segments.length;
    segments.push(absUrl);
    rewrittenLines.push(`${localBasePrefix}/${idx}`);
  }

  if (segments.length === 0) {
    return null;
  }

  const cache = new Map<number, Promise<Uint8Array>>();
  let highWaterConsumed = -1;

  const scheduleFrom = (startIdx: number) => {
    if (signal.aborted) return;
    const limit = Math.min(segments.length, startIdx + concurrency);
    for (let i = Math.max(0, startIdx); i < limit; i++) {
      if (i <= highWaterConsumed || cache.has(i)) continue;
      const p = fetchUrlBufferWithRetry(segments[i], headers, signal, pacer, 7);
      p.catch(() => {});
      cache.set(i, p);
    }
  };

  // Prefetch ngay loạt segment đầu tiên (0..concurrency-1) trong lúc FFmpeg đang khởi động!
  scheduleFrom(0);

  return {
    playlistText: rewrittenLines.join("\n") + "\n",
    segments,
    async getSegment(idx: number): Promise<Uint8Array> {
      if (idx < 0 || idx >= segments.length) {
        throw new Error(`Segment index out of bounds: ${idx}`);
      }
      let p = cache.get(idx);
      if (!p) {
        p = fetchUrlBufferWithRetry(segments[idx], headers, signal, pacer, 7);
        p.catch(() => {});
        cache.set(idx, p);
      }
      // Trượt cửa sổ prefetch sang các segment kế tiếp ngay lập tức
      scheduleFrom(idx + 1);
      const buf = await p;
      // Giải phóng RAM ngay khi đã giao cho FFmpeg
      cache.delete(idx);
      if (idx > highWaterConsumed) {
        highWaterConsumed = idx;
      }
      for (const oldKey of cache.keys()) {
        if (oldKey < idx) {
          cache.delete(oldKey);
        }
      }
      scheduleFrom(idx + 1);
      return buf;
    },
    clear() {
      cache.clear();
    },
  };
}

/**
 * Phục vụ 1 yêu cầu từ FFmpeg cục bộ trên 127.0.0.1 với cơ chế prefetch song song.
 * Hỗ trợ đầy đủ HEAD, Range seek (đọc moov atom), và stream tốc độ cao không tốn ổ đĩa.
 */
async function handleLoopbackRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  source: LoopbackSource,
  masterAbort: AbortController
): Promise<void> {
  const reqAbort = new AbortController();
  const onMasterAbort = () => reqAbort.abort();
  masterAbort.signal.addEventListener("abort", onMasterAbort);
  res.on("close", () => reqAbort.abort());

  try {
    const rangeHeader = typeof req.headers.range === "string" ? req.headers.range : null;

    if (req.method === "HEAD") {
      const probe = await fetch(source.url, {
        headers: { ...source.headers, Range: "bytes=0-0" },
        signal: reqAbort.signal,
        redirect: "follow",
      });
      const total =
        parseContentRangeTotal(probe.headers.get("content-range")) ??
        Number(probe.headers.get("content-length") || 0);
      await probe.body?.cancel().catch(() => {});
      res.writeHead(200, {
        "Content-Type": probe.headers.get("content-type") || "application/octet-stream",
        ...(total > 0 ? { "Content-Length": String(total) } : {}),
        "Accept-Ranges": "bytes",
      });
      res.end();
      return;
    }

    let start = 0;
    let end: number | null = null;
    if (rangeHeader) {
      const m = rangeHeader.match(/bytes=(\d+)-(\d*)/i);
      if (m) {
        start = Number(m[1]) || 0;
        end = m[2] ? Number(m[2]) : null;
      }
    }

    // Nếu FFmpeg chỉ đọc 1 đoạn ngắn cụ thể (seek/probe header/moov) -> passthrough thẳng
    if (end !== null && end >= start && end - start < CHUNK_SIZE * 2) {
      const upstream = await fetch(source.url, {
        headers: { ...source.headers, Range: `bytes=${start}-${end}` },
        signal: reqAbort.signal,
        redirect: "follow",
      });
      const buf = Buffer.from(await upstream.arrayBuffer());
      const outHeaders: Record<string, string> = {
        "Content-Type": upstream.headers.get("content-type") || "application/octet-stream",
        "Content-Length": String(buf.byteLength),
        "Accept-Ranges": "bytes",
      };
      const cr = upstream.headers.get("content-range");
      if (cr) outHeaders["Content-Range"] = cr;
      res.writeHead(upstream.status, outHeaders);
      res.end(buf);
      return;
    }

    // Đọc tuần tự kéo dài từ `start` -> dùng cửa sổ trượt đa kết nối (4x tốc độ YouTube!)
    const firstEnd = end !== null ? Math.min(end, start + CHUNK_SIZE - 1) : start + CHUNK_SIZE - 1;
    const firstRes = await fetch(source.url, {
      headers: { ...source.headers, Range: `bytes=${start}-${firstEnd}` },
      signal: reqAbort.signal,
      redirect: "follow",
    });

    if (!firstRes.ok && firstRes.status !== 206) {
      res.writeHead(firstRes.status || 502);
      res.end();
      return;
    }

    if (firstRes.status === 206) {
      const total = parseContentRangeTotal(firstRes.headers.get("content-range"));
      const firstBuf = new Uint8Array(await firstRes.arrayBuffer());
      const targetEnd =
        end !== null && total
          ? Math.min(end, total - 1)
          : total
            ? total - 1
            : start + firstBuf.byteLength - 1;
      const responseLength = Math.max(0, targetEnd - start + 1);

      const outHeaders: Record<string, string> = {
        "Content-Type": firstRes.headers.get("content-type") || "application/octet-stream",
        "Accept-Ranges": "bytes",
        "Content-Length": String(responseLength),
      };
      if (rangeHeader && total) {
        outHeaders["Content-Range"] = `bytes ${start}-${targetEnd}/${total}`;
        res.writeHead(206, outHeaders);
      } else {
        res.writeHead(200, outHeaders);
      }

      if (firstBuf.byteLength > 0) {
        const ok = res.write(firstBuf);
        if (!ok) {
          await new Promise<void>((resolve) => res.once("drain", resolve));
        }
      }

      const nextStart = start + firstBuf.byteLength;
      if (total && nextStart <= targetEnd && !reqAbort.signal.aborted && !res.destroyed) {
        const stream = createParallelChunkStream(
          source.url,
          source.headers,
          new Uint8Array(0),
          nextStart,
          targetEnd + 1,
          source.concurrency,
          reqAbort.signal
        );
        const reader = stream.getReader();
        try {
          while (!reqAbort.signal.aborted && !res.destroyed) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0) {
              const ok = res.write(value);
              if (!ok) {
                await new Promise<void>((resolve) => res.once("drain", resolve));
              }
            }
          }
        } finally {
          reader.releaseLock();
        }
      }
      if (!res.destroyed) {
        res.end();
      }
      return;
    }

    // Fallback nếu upstream trả 200 toàn bộ
    const cl = firstRes.headers.get("content-length");
    res.writeHead(200, {
      "Content-Type": firstRes.headers.get("content-type") || "application/octet-stream",
      ...(cl ? { "Content-Length": cl } : {}),
    });
    if (firstRes.body) {
      const reader = firstRes.body.getReader();
      try {
        while (!reqAbort.signal.aborted && !res.destroyed) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            const ok = res.write(value);
            if (!ok) {
              await new Promise<void>((resolve) => res.once("drain", resolve));
            }
          }
        }
      } finally {
        reader.releaseLock();
      }
    }
    if (!res.destroyed) {
      res.end();
    }
  } catch {
    if (!res.headersSent && !res.destroyed) {
      res.writeHead(502);
    }
    if (!res.destroyed) {
      res.end();
    }
  } finally {
    masterAbort.signal.removeEventListener("abort", onMasterAbort);
  }
}

/**
 * Ghép Video + Audio DASH/HLS trực tiếp on-the-fly bằng FFmpeg `-c copy` và đẩy thẳng ra HTTP response.
 * - Hỗ trợ cả HTTPS (qua proxy đa kết nối 6 luồng cục bộ) lẫn HLS (.m3u8) để vượt tường 403 của YouTube.
 * - Tự động thử lại bằng nguồn dự phòng HLS nếu nguồn HTTPS gặp 403 lúc khởi tạo.
 */
async function runSingleFfmpegPipeAttempt(params: {
  videoUrl: string;
  audioUrl: string | null;
  videoIsHls?: boolean;
  audioIsHls?: boolean;
  videoHeaders?: Record<string, string>;
  audioHeaders?: Record<string, string>;
  fileName: string;
  mimeType: string;
  signal?: AbortSignal;
}): Promise<Response> {
  const ffmpegBin = findFfmpegExecutable();
  if (!ffmpegBin) {
    throw new Error("Máy chủ chưa cài ffmpeg để ghép video HD trực tiếp.");
  }

  const audioOnly = !params.audioUrl;
  const videoHeaders = sanitizeUpstreamHeaders(params.videoHeaders);
  const audioHeaders = sanitizeUpstreamHeaders(params.audioHeaders ?? params.videoHeaders);

  const secret = crypto.randomBytes(12).toString("hex");
  const masterAbort = new AbortController();

  const videoSource: LoopbackSource = {
    url: params.videoUrl,
    headers: videoHeaders,
    concurrency: VIDEO_CONCURRENCY,
  };
  const audioSource: LoopbackSource = {
    url: params.audioUrl || params.videoUrl,
    headers: audioHeaders,
    concurrency: AUDIO_CONCURRENCY,
  };

  let videoHlsPool: HlsPrefetchPool | null = null;
  let audioHlsPool: HlsPrefetchPool | null = null;

  const server = http.createServer((req, res) => {
    const reqUrl = req.url || "";
    if (reqUrl === `/${secret}/video`) {
      void handleLoopbackRequest(req, res, videoSource, masterAbort);
      return;
    }
    if (reqUrl === `/${secret}/audio`) {
      void handleLoopbackRequest(req, res, audioSource, masterAbort);
      return;
    }
    if (reqUrl === `/${secret}/video.m3u8` && videoHlsPool) {
      res.writeHead(200, {
        "Content-Type": "application/vnd.apple.mpegurl",
        "Content-Length": String(Buffer.byteLength(videoHlsPool.playlistText, "utf-8")),
      });
      res.end(videoHlsPool.playlistText);
      return;
    }
    if (reqUrl === `/${secret}/audio.m3u8` && audioHlsPool) {
      res.writeHead(200, {
        "Content-Type": "application/vnd.apple.mpegurl",
        "Content-Length": String(Buffer.byteLength(audioHlsPool.playlistText, "utf-8")),
      });
      res.end(audioHlsPool.playlistText);
      return;
    }
    const vsegMatch = reqUrl.match(new RegExp(`^/${secret}/vseg/(\\d+)$`));
    if (vsegMatch && videoHlsPool) {
      const idx = Number(vsegMatch[1]);
      void videoHlsPool
        .getSegment(idx)
        .then((buf) => {
          if (res.destroyed) return;
          res.writeHead(200, {
            "Content-Type": "application/octet-stream",
            "Content-Length": String(buf.byteLength),
          });
          res.end(buf);
        })
        .catch(() => {
          if (!res.headersSent && !res.destroyed) res.writeHead(502);
          if (!res.destroyed) res.end();
        });
      return;
    }
    const asegMatch = reqUrl.match(new RegExp(`^/${secret}/aseg/(\\d+)$`));
    if (asegMatch && audioHlsPool) {
      const idx = Number(asegMatch[1]);
      void audioHlsPool
        .getSegment(idx)
        .then((buf) => {
          if (res.destroyed) return;
          res.writeHead(200, {
            "Content-Type": "application/octet-stream",
            "Content-Length": String(buf.byteLength),
          });
          res.end(buf);
        })
        .catch(() => {
          if (!res.headersSent && !res.destroyed) res.writeHead(502);
          if (!res.destroyed) res.end();
        });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    server.close();
    throw new Error("Không thể mở cổng nội bộ cho FFmpeg stream.");
  }
  const port = addr.port;

  // Khởi tạo song song các pool HLS Prefetch dùng chung 1 bộ điều nhịp (Token-Bucket Pacer) chống YouTube 401!
  const hlsPacer = createHlsRatePacer(IS_RENDER ? 55 : 28);
  try {
    const initTasks: Array<Promise<void>> = [];
    if (audioOnly && params.videoIsHls) {
      initTasks.push(
        createHlsPrefetchPool(
          params.videoUrl,
          videoHeaders,
          `http://127.0.0.1:${port}/${secret}/vseg`,
          HLS_AUDIO_PREFETCH,
          hlsPacer,
          masterAbort.signal
        ).then((pool) => {
          videoHlsPool = pool;
        })
      );
    } else {
      if (params.videoIsHls) {
        initTasks.push(
          createHlsPrefetchPool(
            params.videoUrl,
            videoHeaders,
            `http://127.0.0.1:${port}/${secret}/vseg`,
            HLS_VIDEO_PREFETCH,
            hlsPacer,
            masterAbort.signal
          ).then((pool) => {
            videoHlsPool = pool;
          })
        );
      }
      if (params.audioUrl && params.audioIsHls) {
        initTasks.push(
          createHlsPrefetchPool(
            params.audioUrl,
            audioHeaders,
            `http://127.0.0.1:${port}/${secret}/aseg`,
            HLS_AUDIO_PREFETCH,
            hlsPacer,
            masterAbort.signal
          ).then((pool) => {
            audioHlsPool = pool;
          })
        );
      }
    }
    if (initTasks.length > 0) {
      await Promise.all(initTasks);
    }
  } catch (err) {
    masterAbort.abort();
    server.close();
    throw err;
  }

  const ffmpegArgs = ["-hide_banner", "-loglevel", "error", "-nostdin"];

  if (audioOnly) {
    if (videoHlsPool) {
      ffmpegArgs.push(
        "-http_persistent", "1",
        "-i", `http://127.0.0.1:${port}/${secret}/video.m3u8`
      );
    } else {
      ffmpegArgs.push(
        "-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "3",
        "-i", params.videoUrl
      );
    }
    ffmpegArgs.push(
      "-vn",
      "-c:a", "copy",
      "-bsf:a", "aac_adtstoasc",
      "-movflags", "frag_keyframe+empty_moov+default_base_moof",
      "-f", "mp4",
      "pipe:1"
    );
  } else {
    if (params.videoIsHls) {
      if (videoHlsPool) {
        ffmpegArgs.push("-http_persistent", "1", "-i", `http://127.0.0.1:${port}/${secret}/video.m3u8`);
      } else {
        ffmpegArgs.push("-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "3", "-i", params.videoUrl);
      }
    } else {
      ffmpegArgs.push("-i", `http://127.0.0.1:${port}/${secret}/video`);
    }

    if (params.audioIsHls) {
      if (audioHlsPool) {
        ffmpegArgs.push("-http_persistent", "1", "-i", `http://127.0.0.1:${port}/${secret}/audio.m3u8`);
      } else {
        ffmpegArgs.push("-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "3", "-i", params.audioUrl!);
      }
    } else {
      ffmpegArgs.push("-i", `http://127.0.0.1:${port}/${secret}/audio`);
    }

    ffmpegArgs.push("-map", "0:v:0", "-map", "1:a:0", "-c", "copy");
    if (params.audioIsHls) {
      ffmpegArgs.push("-bsf:a", "aac_adtstoasc");
    }
    ffmpegArgs.push(
      "-movflags", "frag_keyframe+empty_moov+default_base_moof",
      "-f", "mp4",
      "pipe:1"
    );
  }

  const child = spawn(ffmpegBin, ffmpegArgs, {
    stdio: ["ignore", "pipe", "pipe"],
  });

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    masterAbort.abort();
    videoHlsPool?.clear();
    audioHlsPool?.clear();
    params.signal?.removeEventListener("abort", onAbort);
    try {
      if (!child.killed) child.kill();
    } catch {
      // ignore
    }
    try {
      server.close();
    } catch {
      // ignore
    }
  };

  const onAbort = () => cleanup();
  params.signal?.addEventListener("abort", onAbort);

  let stderrBuf = "";
  child.stderr.on("data", (chunk: Buffer) => {
    if (stderrBuf.length < 800) {
      stderrBuf += chunk.toString("utf-8");
    }
  });

  // Đợi chunk byte đầu tiên từ FFmpeg để đảm bảo stream hợp lệ trước khi trả HTTP 200
  const firstChunk = await new Promise<Buffer>((resolve, reject) => {
    const startupTimer = setTimeout(() => {
      cleanup();
      reject(new Error("Quá thời gian khởi tạo luồng ghép video HD (25s)."));
    }, 25_000);

    const onFirstData = (chunk: Buffer) => {
      clearTimeout(startupTimer);
      child.stdout.pause();
      child.off("error", onErr);
      child.off("close", onCloseBeforeData);
      resolve(chunk);
    };

    const onErr = (err: Error) => {
      clearTimeout(startupTimer);
      cleanup();
      reject(new Error(`Không thể chạy FFmpeg: ${err.message}`));
    };

    const onCloseBeforeData = (code: number | null) => {
      clearTimeout(startupTimer);
      cleanup();
      const detail = stderrBuf.trim().slice(0, 220);
      reject(
        new Error(
          detail
            ? `FFmpeg dừng sớm (mã ${code ?? "?"}): ${detail}`
            : `Không thể ghép luồng video/audio (mã ${code ?? "?"}).`
        )
      );
    };

    child.stdout.once("data", onFirstData);
    child.once("error", onErr);
    child.once("close", onCloseBeforeData);
  });

  let pushedFirst = false;
  let streamEnded = false;

  const bodyStream = new ReadableStream<Uint8Array>({
    start(controller) {
      child.stdout.on("data", (chunk: Buffer) => {
        if (streamEnded) return;
        try {
          controller.enqueue(new Uint8Array(chunk));
          if ((controller.desiredSize ?? 1) <= 0) {
            child.stdout.pause();
          }
        } catch {
          streamEnded = true;
          cleanup();
        }
      });

      child.stdout.on("end", () => {
        if (!streamEnded) {
          streamEnded = true;
          try {
            controller.close();
          } catch {
            // ignore
          }
        }
        cleanup();
      });

      child.on("close", () => {
        if (!streamEnded) {
          streamEnded = true;
          try {
            controller.close();
          } catch {
            // ignore
          }
        }
        cleanup();
      });

      child.on("error", (err) => {
        if (!streamEnded) {
          streamEnded = true;
          try {
            controller.error(err);
          } catch {
            // ignore
          }
        }
        cleanup();
      });
    },
    pull(controller) {
      if (!pushedFirst) {
        pushedFirst = true;
        if (firstChunk.byteLength > 0) {
          controller.enqueue(new Uint8Array(firstChunk));
        }
      }
      if (!streamEnded) {
        child.stdout.resume();
      }
    },
    cancel() {
      streamEnded = true;
      cleanup();
    },
  });

  return new Response(bodyStream, {
    status: 200,
    headers: {
      "Content-Type": params.mimeType,
      "Content-Disposition": buildContentDisposition(params.fileName),
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Accel-Buffering": "no",
    },
  });
}

export async function createFfmpegPipeResponse(params: {
  videoUrl: string;
  audioUrl: string | null;
  videoIsHls?: boolean;
  audioIsHls?: boolean;
  videoFallbackUrl?: string | null;
  audioFallbackUrl?: string | null;
  videoHeaders?: Record<string, string>;
  audioHeaders?: Record<string, string>;
  fileName: string;
  mimeType: string;
  signal?: AbortSignal;
}): Promise<Response> {
  try {
    return await runSingleFfmpegPipeAttempt(params);
  } catch (err) {
    if (params.signal?.aborted) throw err;
    const hasFallback = Boolean(params.videoFallbackUrl || params.audioFallbackUrl);
    if (!hasFallback) throw err;
    // Tự động chuyển sang luồng dự phòng HLS (.m3u8) nếu HTTPS bị YouTube 403!
    return await runSingleFfmpegPipeAttempt({
      ...params,
      videoUrl: params.videoFallbackUrl || params.videoUrl,
      videoIsHls: params.videoFallbackUrl ? true : params.videoIsHls,
      audioUrl: params.audioUrl ? (params.audioFallbackUrl || params.audioUrl) : null,
      audioIsHls: params.audioFallbackUrl ? true : params.audioIsHls,
    });
  }
}
