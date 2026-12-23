import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  DownloadQuality,
  DownloadStreamEvent,
  DownloadStreamMode,
  PublicDownloadFormat,
  ResolvedVideoInfo,
} from "./types";
import { findFfmpegExecutable } from "./streamProxy";

export interface ResolvedFormatInternal {
  id: string;
  quality: DownloadQuality | "360p";
  label: string;
  resolution: string;
  ext: string;
  fileSize: number;
  fileName: string;
  mode: DownloadStreamMode;
  videoUrl: string;
  audioUrl: string | null;
  videoIsHls?: boolean;
  audioIsHls?: boolean;
  videoFallbackUrl?: string | null;
  audioFallbackUrl?: string | null;
  headers: Record<string, string>;
  audioHeaders?: Record<string, string>;
  videoSize?: number;
  audioSize?: number;
  fps?: number | null;
  vcodec?: string | null;
  acodec?: string | null;
}

export interface ResolvedVideoSession {
  sessionId: string;
  url: string;
  title: string;
  thumbnail: string | null;
  duration: number;
  platform: string;
  uploader: string | null;
  hasFfmpeg: boolean;
  formats: ResolvedFormatInternal[];
  createdAt: number;
  expiresAt: number;
}

export interface PreparedDownloadEntry {
  token: string;
  filePath: string;
  tempDir: string;
  fileName: string;
  fileSize: number;
  mimeType: string;
  title: string;
  ext: string;
  resolution: string;
  duration: number;
  hasFfmpeg: boolean;
  platform: string;
  createdAt: number;
  expiresAt: number;
}

const ENTRY_TTL_MS = 10 * 60 * 1000; // 10 phút
const POST_DOWNLOAD_TTL_MS = 2 * 60 * 1000; // Giữ thêm 2 phút phòng trình duyệt retry / IDM
const DOWNLOAD_TIMEOUT_MS = 4 * 60 * 1000; // 4 phút
const RESOLVE_TTL_MS = 15 * 60 * 1000; // Cache link CDN 15 phút (YouTube URL sống ~6h)
const RESOLVE_TIMEOUT_MS = 55 * 1000; // 55 giây tối đa (Python tự cắt deadline mềm ở 32s để trả lỗi thật)
const MAX_RESOLVED_SESSIONS = 80;

const ALLOWED_HOST_SUFFIXES = [
  "youtube.com",
  "youtu.be",
  "tiktok.com",
  "douyin.com",
  "facebook.com",
  "fb.watch",
  "instagram.com",
  "x.com",
  "twitter.com",
  "vimeo.com",
  "dailymotion.com",
  "dai.ly",
  "bilibili.com",
  "b23.tv",
  "twitch.tv",
  "reddit.com",
  "v.redd.it",
  "threads.net",
  "threads.com",
  "pinterest.com",
  "pin.it",
  "soundcloud.com",
];

declare global {
  // eslint-disable-next-line no-var
  var __ytCheckerDownloadStore: Map<string, PreparedDownloadEntry> | undefined;
  // eslint-disable-next-line no-var
  var __ytCheckerResolvedStore: Map<string, ResolvedVideoSession> | undefined;
  // eslint-disable-next-line no-var
  var __ytCheckerResolvedByUrl: Map<string, string> | undefined;
}

function getDownloadStore(): Map<string, PreparedDownloadEntry> {
  if (!globalThis.__ytCheckerDownloadStore) {
    globalThis.__ytCheckerDownloadStore = new Map();
  }
  return globalThis.__ytCheckerDownloadStore;
}

function getResolvedStore(): Map<string, ResolvedVideoSession> {
  if (!globalThis.__ytCheckerResolvedStore) {
    globalThis.__ytCheckerResolvedStore = new Map();
  }
  return globalThis.__ytCheckerResolvedStore;
}

function getResolvedByUrlStore(): Map<string, string> {
  if (!globalThis.__ytCheckerResolvedByUrl) {
    globalThis.__ytCheckerResolvedByUrl = new Map();
  }
  return globalThis.__ytCheckerResolvedByUrl;
}

export function resolvePythonExecutable(): string {
  if (process.env.PYTHON_BIN && fs.existsSync(process.env.PYTHON_BIN)) {
    return process.env.PYTHON_BIN;
  }

  // Ưu tiên môi trường .venv ngay trong thư mục dự án (hỗ trợ uv / venv trên Windows & Linux)
  const venvCandidates =
    process.platform === "win32"
      ? [
          path.join(process.cwd(), ".venv", "Scripts", "python.exe"),
          path.join(process.cwd(), "scripts", ".venv", "Scripts", "python.exe"),
        ]
      : [
          path.join(process.cwd(), ".venv", "bin", "python"),
          path.join(process.cwd(), "scripts", ".venv", "bin", "python"),
        ];
  for (const candidate of venvCandidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  const localAppData = process.env.LOCALAPPDATA;
  if (localAppData) {
    const candidates = [
      path.join(localAppData, "Programs", "Python", "Python313", "python.exe"),
      path.join(localAppData, "Programs", "Python", "Python312", "python.exe"),
      path.join(localAppData, "Programs", "Python", "Python311", "python.exe"),
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  }

  return process.platform === "win32" ? "python" : "python3";
}

function cleanupTempDir(dirPath: string): void {
  try {
    if (dirPath && fs.existsSync(dirPath)) {
      fs.rmSync(dirPath, { recursive: true, force: true });
    }
  } catch {
    // ignore
  }
}

export function cleanupExpiredDownloads(): void {
  const store = getDownloadStore();
  const now = Date.now();
  for (const [token, entry] of store.entries()) {
    if (entry.expiresAt <= now) {
      cleanupTempDir(entry.tempDir);
      store.delete(token);
    }
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function getTokenTempDir(token: string): string {
  return path.join(os.tmpdir(), `yt_checker_dl_${token}`);
}

export function getPreparedDownload(token: string): PreparedDownloadEntry | null {
  cleanupExpiredDownloads();
  const store = getDownloadStore();
  let entry = store.get(token);

  // Fallback đọc từ đĩa (meta.json) phòng trường hợp Next.js reload module / đa worker
  if (!entry && UUID_RE.test(token)) {
    try {
      const dir = getTokenTempDir(token);
      const metaPath = path.join(dir, "meta.json");
      if (fs.existsSync(metaPath)) {
        const parsed = JSON.parse(fs.readFileSync(metaPath, "utf-8")) as PreparedDownloadEntry;
        if (parsed && parsed.expiresAt > Date.now() && parsed.filePath && fs.existsSync(parsed.filePath)) {
          entry = parsed;
          store.set(token, entry);
        } else {
          cleanupTempDir(dir);
        }
      }
    } catch {
      // ignore
    }
  }

  if (!entry) return null;
  if (!fs.existsSync(entry.filePath)) {
    cleanupTempDir(entry.tempDir);
    store.delete(token);
    return null;
  }
  return entry;
}

export function touchAfterDownload(token: string): void {
  const store = getDownloadStore();
  const entry = store.get(token);
  if (!entry) return;
  entry.expiresAt = Math.min(entry.expiresAt, Date.now() + POST_DOWNLOAD_TTL_MS);
  setTimeout(() => {
    cleanupExpiredDownloads();
  }, POST_DOWNLOAD_TTL_MS + 1_500).unref?.();
}

export function guessMimeType(ext: string): string {
  const clean = (ext || "").toLowerCase().replace(/^\./, "");
  switch (clean) {
    case "mp4":
      return "video/mp4";
    case "webm":
      return "video/webm";
    case "mkv":
      return "video/x-matroska";
    case "mov":
      return "video/quicktime";
    case "mp3":
      return "audio/mpeg";
    case "m4a":
      return "audio/mp4";
    case "opus":
      return "audio/opus";
    case "ogg":
      return "audio/ogg";
    case "wav":
      return "audio/wav";
    default:
      return "application/octet-stream";
  }
}

function isPrivateOrLocalHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (
    h === "localhost" ||
    h === "::1" ||
    h.endsWith(".local") ||
    h.endsWith(".internal")
  ) {
    return true;
  }
  if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h)) {
    return true;
  }
  const m172 = h.match(/^172\.(\d+)\./);
  if (m172) {
    const second = Number(m172[1]);
    if (second >= 16 && second <= 31) return true;
  }
  return false;
}

export function normalizeDownloadUrl(rawInput: string): { url: string } | { error: string } {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return { error: "Vui lòng nhập link video cần tải." };
  }

  // Hỗ trợ dán trực tiếp YouTube Video ID (11 ký tự)
  if (/^[A-Za-z0-9_-]{11}$/.test(trimmed)) {
    return { url: `https://www.youtube.com/watch?v=${trimmed}` };
  }

  let candidate = trimmed;
  if (!/^https?:\/\//i.test(candidate)) {
    candidate = `https://${candidate}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return { error: "Đường link không đúng định dạng URL." };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { error: "Chỉ hỗ trợ đường link http:// hoặc https://." };
  }

  const host = parsed.hostname.toLowerCase();
  if (isPrivateOrLocalHost(host)) {
    return { error: "Không hỗ trợ địa chỉ nội bộ." };
  }

  const isAllowed = ALLOWED_HOST_SUFFIXES.some(
    (suffix) => host === suffix || host.endsWith(`.${suffix}`)
  );
  if (!isAllowed) {
    return {
      error:
        "Nền tảng chưa được hỗ trợ. Hãy dán link YouTube, TikTok, Facebook, Instagram, Douyin, X/Twitter...",
    };
  }

  return { url: parsed.toString() };
}

export function normalizeQuality(raw?: string): DownloadQuality {
  if (
    raw === "best" ||
    raw === "1080p" ||
    raw === "720p" ||
    raw === "480p" ||
    raw === "audio"
  ) {
    return raw;
  }
  return "best";
}

export async function runVideoDownload(
  url: string,
  quality: DownloadQuality,
  onEvent: (event: DownloadStreamEvent) => void,
  signal?: AbortSignal
): Promise<void> {
  cleanupExpiredDownloads();

  const token = crypto.randomUUID();
  const tempDir = getTokenTempDir(token);
  fs.mkdirSync(tempDir, { recursive: true });
  const scriptPath = path.join(process.cwd(), "scripts", "download_video.py");
  const pythonBin = resolvePythonExecutable();

  return new Promise<void>((resolve) => {
    let settled = false;
    let readyEmitted = false;
    let stdoutBuf = "";
    let stderrBuf = "";

    const child = spawn(pythonBin, [scriptPath, url, tempDir, quality], {
      env: {
        ...process.env,
        NODE_BIN: process.execPath,
        PYTHONIOENCODING: "utf-8",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    const finish = (shouldCleanup: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutId);
      signal?.removeEventListener("abort", onAbort);
      if (shouldCleanup) {
        cleanupTempDir(tempDir);
      }
      resolve();
    };

    const onAbort = () => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      finish(true);
    };

    signal?.addEventListener("abort", onAbort);

    const timeoutId = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      if (!readyEmitted) {
        onEvent({
          type: "error",
          error: "Quá thời gian tải video (4 phút). Hãy thử chọn chất lượng thấp hơn (720p/480p).",
        });
      }
      finish(true);
    }, DOWNLOAD_TIMEOUT_MS);

    const handleLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) return;
      try {
        const msg = JSON.parse(trimmed) as
          | { type: "status"; stage: "info" | "downloading" | "merging"; message: string }
          | {
              type: "progress";
              percent: number;
              downloadedBytes: number;
              totalBytes: number;
              speedBytes: number;
              eta: number | null;
              message: string;
            }
          | {
              type: "done";
              filePath: string;
              fileName: string;
              fileSize: number;
              title: string;
              ext: string;
              resolution: string;
              duration: number;
              hasFfmpeg: boolean;
              platform: string;
            }
          | { type: "error"; error: string };

        if (msg.type === "status" || msg.type === "progress") {
          onEvent(msg);
        } else if (msg.type === "error") {
          readyEmitted = true;
          onEvent({ type: "error", error: msg.error });
        } else if (msg.type === "done") {
          const now = Date.now();
          const entry: PreparedDownloadEntry = {
            token,
            filePath: msg.filePath,
            tempDir,
            fileName: msg.fileName,
            fileSize: msg.fileSize,
            mimeType: guessMimeType(msg.ext),
            title: msg.title,
            ext: msg.ext,
            resolution: msg.resolution,
            duration: msg.duration,
            hasFfmpeg: msg.hasFfmpeg,
            platform: msg.platform,
            createdAt: now,
            expiresAt: now + ENTRY_TTL_MS,
          };
          getDownloadStore().set(token, entry);
          try {
            fs.writeFileSync(path.join(tempDir, "meta.json"), JSON.stringify(entry), "utf-8");
          } catch {
            // ignore
          }
          readyEmitted = true;
          onEvent({
            type: "ready",
            token,
            downloadUrl: `/api/download?token=${encodeURIComponent(token)}`,
            fileName: entry.fileName,
            fileSize: entry.fileSize,
            title: entry.title,
            ext: entry.ext,
            resolution: entry.resolution,
            duration: entry.duration,
            hasFfmpeg: entry.hasFfmpeg,
            platform: entry.platform,
          });
        }
      } catch {
        // ignore non-JSON output
      }
    };

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBuf += chunk.toString("utf-8");
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? "";
      for (const line of lines) {
        handleLine(line);
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrBuf.length < 1000) {
        stderrBuf += chunk.toString("utf-8");
      }
    });

    child.on("error", (err) => {
      if (!readyEmitted) {
        onEvent({
          type: "error",
          error: `Không thể chạy Python tải video: ${err.message}`,
        });
      }
      finish(true);
    });

    child.on("close", (code) => {
      if (stdoutBuf.trim()) {
        handleLine(stdoutBuf);
      }
      if (!readyEmitted) {
        const detail = stderrBuf.trim().slice(0, 180);
        onEvent({
          type: "error",
          error: detail
            ? `Tải video thất bại (mã ${code ?? "?"}): ${detail}`
            : "Không thể tải video từ đường link này.",
        });
        finish(true);
        return;
      }
      // Nếu đã emit ready -> giữ lại tempDir cho GET /api/download stream về trình duyệt
      const kept = Array.from(getDownloadStore().values()).some((e) => e.tempDir === tempDir);
      finish(!kept);
    });
  });
}

function getSessionMetaFile(sessionId: string): string {
  return path.join(os.tmpdir(), `yt_checker_info_${sessionId}.json`);
}

function cleanupExpiredSessions(): void {
  const store = getResolvedStore();
  const byUrl = getResolvedByUrlStore();
  const now = Date.now();

  for (const [id, session] of store.entries()) {
    if (session.expiresAt <= now) {
      store.delete(id);
      if (byUrl.get(session.url) === id) {
        byUrl.delete(session.url);
      }
      try {
        const metaFile = getSessionMetaFile(id);
        if (fs.existsSync(metaFile)) fs.unlinkSync(metaFile);
      } catch {
        // ignore
      }
    }
  }

  // Giới hạn số lượng session lưu trong RAM (tránh phình RAM trên Render 512MB)
  while (store.size > MAX_RESOLVED_SESSIONS) {
    const oldestKey = store.keys().next().value;
    if (!oldestKey) break;
    const oldest = store.get(oldestKey);
    store.delete(oldestKey);
    if (oldest && byUrl.get(oldest.url) === oldestKey) {
      byUrl.delete(oldest.url);
    }
    try {
      const metaFile = getSessionMetaFile(oldestKey);
      if (fs.existsSync(metaFile)) fs.unlinkSync(metaFile);
    } catch {
      // ignore
    }
  }
}

function sanitizeFileNameJs(name: string, fallback = "video"): string {
  const clean = (name || "")
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[. ]+|[. ]+$/g, "");
  return (clean || fallback).slice(0, 110).replace(/^[. ]+|[. ]+$/g, "") || fallback;
}

function toPublicVideoInfo(
  session: ResolvedVideoSession,
  cached: boolean,
  resolveMs: number
): ResolvedVideoInfo {
  const formats: PublicDownloadFormat[] = session.formats.map((f) => ({
    id: f.id,
    quality: f.quality,
    label: f.label,
    resolution: f.resolution,
    ext: f.ext,
    fileSize: f.fileSize,
    fileName: f.fileName,
    mode: f.mode,
    streamUrl: `/api/download/stream?session=${encodeURIComponent(session.sessionId)}&format=${encodeURIComponent(f.id)}`,
    fps: f.fps ?? null,
    vcodec: f.vcodec ?? null,
    acodec: f.acodec ?? null,
  }));

  return {
    sessionId: session.sessionId,
    url: session.url,
    title: session.title,
    thumbnail: session.thumbnail,
    duration: session.duration,
    platform: session.platform,
    uploader: session.uploader,
    hasFfmpeg: session.hasFfmpeg,
    cached,
    resolveMs,
    formats,
  };
}

/**
 * Đường tắt siêu tốc cho TikTok (~0.4s, không cần khởi động Python) bằng TikWM HD API không logo.
 */
async function tryResolveTikTokFast(
  url: string,
  signal?: AbortSignal
): Promise<Omit<ResolvedVideoSession, "sessionId" | "createdAt" | "expiresAt"> | null> {
  if (!url.toLowerCase().includes("tiktok.com")) return null;
  if (url.toLowerCase().includes("/photo/")) {
    throw new Error("Bài đăng TikTok này là dạng ảnh (/photo/), không phải video để tải.");
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8_000);
    const onOuterAbort = () => controller.abort();
    signal?.addEventListener("abort", onOuterAbort);

    let payload: {
      code?: number;
      data?: {
        id?: string;
        title?: string;
        cover?: string;
        duration?: number;
        hdplay?: string;
        play?: string;
        wmplay?: string;
        music?: string;
        hd_size?: number;
        size?: number;
        author?: { nickname?: string; unique_id?: string };
      };
    };

    try {
      const apiUrl = `https://www.tikwm.com/api/?hd=1&url=${encodeURIComponent(url)}`;
      const res = await fetch(apiUrl, {
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36",
          Accept: "application/json",
        },
        signal: controller.signal,
      });
      if (!res.ok) return null;
      payload = (await res.json()) as typeof payload;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onOuterAbort);
    }

    if (payload.code !== 0 || !payload.data) return null;
    const d = payload.data;
    const fixUrl = (u?: string) => (u ? (u.startsWith("/") ? `https://www.tikwm.com${u}` : u) : "");
    const hdUrl = fixUrl(d.hdplay);
    const sdUrl = fixUrl(d.play);
    const musicUrl = fixUrl(d.music);
    const bestVideoUrl = hdUrl || sdUrl || fixUrl(d.wmplay);
    if (!bestVideoUrl) return null;

    const title = String(d.title || d.id || "tiktok_video").trim();
    const vidId = String(d.id || "").trim();
    const safeTitle = sanitizeFileNameJs(title, vidId || "tiktok");
    const suffix = vidId && !safeTitle.includes(vidId) ? `_${vidId}` : "";
    const headers = {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36",
      Referer: "https://www.tikwm.com/",
    };

    const formats: ResolvedFormatInternal[] = [];
    if (hdUrl) {
      formats.push({
        id: "1080p",
        quality: "1080p",
        label: "HD Không Logo (MP4)",
        resolution: "HD",
        ext: "mp4",
        fileSize: Number(d.hd_size || d.size || 0),
        fileName: `${safeTitle}${suffix}_HD.mp4`,
        mode: "direct_proxy",
        videoUrl: hdUrl,
        audioUrl: null,
        headers,
      });
    }
    if (sdUrl && sdUrl !== hdUrl) {
      formats.push({
        id: "720p",
        quality: "720p",
        label: "Tiêu chuẩn Không Logo (MP4)",
        resolution: "720p",
        ext: "mp4",
        fileSize: Number(d.size || 0),
        fileName: `${safeTitle}${suffix}.mp4`,
        mode: "direct_proxy",
        videoUrl: sdUrl,
        audioUrl: null,
        headers,
      });
    }
    if (formats.length === 0) {
      formats.push({
        id: "best",
        quality: "best",
        label: "Video TikTok (MP4)",
        resolution: "MP4",
        ext: "mp4",
        fileSize: Number(d.size || 0),
        fileName: `${safeTitle}${suffix}.mp4`,
        mode: "direct_proxy",
        videoUrl: bestVideoUrl,
        audioUrl: null,
        headers,
      });
    }
    if (musicUrl) {
      formats.push({
        id: "audio",
        quality: "audio",
        label: "Nhạc nền gốc (MP3)",
        resolution: "Audio",
        ext: "mp3",
        fileSize: 0,
        fileName: `${safeTitle}${suffix}.mp3`,
        mode: "direct_proxy",
        videoUrl: musicUrl,
        audioUrl: null,
        headers,
      });
    }

    return {
      url,
      title,
      thumbnail: fixUrl(d.cover) || null,
      duration: Number(d.duration || 0),
      platform: "tiktok",
      uploader: d.author?.nickname || (d.author?.unique_id ? `@${d.author.unique_id}` : null),
      hasFfmpeg: Boolean(findFfmpegExecutable()),
      formats,
    };
  } catch (err) {
    if (err instanceof Error && err.message.includes("/photo/")) {
      throw err;
    }
    return null;
  }
}

export function getResolvedSession(sessionId: string): ResolvedVideoSession | null {
  cleanupExpiredSessions();
  const store = getResolvedStore();
  let session = store.get(sessionId);

  if (!session && UUID_RE.test(sessionId)) {
    try {
      const metaFile = getSessionMetaFile(sessionId);
      if (fs.existsSync(metaFile)) {
        const parsed = JSON.parse(fs.readFileSync(metaFile, "utf-8")) as ResolvedVideoSession;
        if (parsed && parsed.expiresAt > Date.now() && Array.isArray(parsed.formats)) {
          session = parsed;
          store.set(sessionId, session);
          getResolvedByUrlStore().set(session.url, sessionId);
        } else {
          fs.unlinkSync(metaFile);
        }
      }
    } catch {
      // ignore
    }
  }

  return session ?? null;
}

/**
 * Phân tích link cực nhanh theo cơ chế ytsave.to (không tải file về đĩa) + cache RAM 15 phút.
 */
export async function resolveVideoInfo(
  url: string,
  forceRefresh = false,
  signal?: AbortSignal
): Promise<ResolvedVideoInfo> {
  cleanupExpiredSessions();
  const startedAt = Date.now();

  if (!forceRefresh) {
    const existingId = getResolvedByUrlStore().get(url);
    if (existingId) {
      const cachedSession = getResolvedSession(existingId);
      if (cachedSession && cachedSession.expiresAt > Date.now() + 60_000) {
        return toPublicVideoInfo(cachedSession, true, Date.now() - startedAt);
      }
    }
  }

  // 1. Đường tắt siêu tốc cho TikTok (Node-native, ~0.4s)
  const fastTikTok = await tryResolveTikTokFast(url, signal);
  if (fastTikTok) {
    const now = Date.now();
    const sessionId = crypto.randomUUID();
    const session: ResolvedVideoSession = {
      ...fastTikTok,
      sessionId,
      createdAt: now,
      expiresAt: now + RESOLVE_TTL_MS,
    };
    getResolvedStore().set(sessionId, session);
    getResolvedByUrlStore().set(url, sessionId);
    try {
      fs.writeFileSync(getSessionMetaFile(sessionId), JSON.stringify(session), "utf-8");
    } catch {
      // ignore
    }
    return toPublicVideoInfo(session, false, Date.now() - startedAt);
  }

  // 2. YouTube / Facebook / Instagram / các nền tảng khác -> gọi scripts/resolve_video.py (download=False)
  const scriptPath = path.join(process.cwd(), "scripts", "resolve_video.py");
  const pythonBin = resolvePythonExecutable();

  const resolved = await new Promise<Omit<ResolvedVideoSession, "sessionId" | "createdAt" | "expiresAt">>(
    (resolve, reject) => {
      let settled = false;
      let stdoutBuf = "";
      let stderrBuf = "";

      const child = spawn(pythonBin, [scriptPath, url], {
        env: {
          ...process.env,
          NODE_BIN: process.execPath,
          PYTHONIOENCODING: "utf-8",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });

      const finish = (cb: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutId);
        signal?.removeEventListener("abort", onAbort);
        cb();
      };

      const onAbort = () => {
        try {
          child.kill();
        } catch {
          // ignore
        }
        finish(() => reject(new Error("Đã hủy phân tích đường link.")));
      };
      signal?.addEventListener("abort", onAbort);

      const timeoutId = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // ignore
        }
        finish(() => reject(new Error("Quá thời gian phân tích link video (45s).")));
      }, RESOLVE_TIMEOUT_MS);

      child.stdout.on("data", (chunk: Buffer) => {
        stdoutBuf += chunk.toString("utf-8");
      });

      child.stderr.on("data", (chunk: Buffer) => {
        if (stderrBuf.length < 1000) {
          stderrBuf += chunk.toString("utf-8");
        }
      });

      child.on("error", (err) => {
        finish(() => reject(new Error(`Không thể chạy Python phân tích link: ${err.message}`)));
      });

      child.on("close", (code) => {
        const lines = stdoutBuf
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => l.startsWith("{"));
        const lastJson = lines[lines.length - 1];
        if (!lastJson) {
          const detail = stderrBuf.trim().slice(0, 180);
          finish(() =>
            reject(
              new Error(
                detail
                  ? `Phân tích link thất bại (mã ${code ?? "?"}): ${detail}`
                  : "Không trích xuất được danh sách định dạng tải từ đường link này."
              )
            )
          );
          return;
        }

        try {
          const parsed = JSON.parse(lastJson) as
            | {
                ok: true;
                title: string;
                thumbnail: string | null;
                duration: number;
                platform: string;
                uploader: string | null;
                hasFfmpeg: boolean;
                formats: ResolvedFormatInternal[];
              }
            | { ok: false; error: string };

          if (!parsed.ok) {
            finish(() => reject(new Error(parsed.error || "Không thể phân tích đường link.")));
            return;
          }

          finish(() =>
            resolve({
              url,
              title: parsed.title,
              thumbnail: parsed.thumbnail,
              duration: parsed.duration,
              platform: parsed.platform,
              uploader: parsed.uploader,
              hasFfmpeg: parsed.hasFfmpeg,
              formats: parsed.formats,
            })
          );
        } catch {
          finish(() => reject(new Error("Dữ liệu định dạng trả về không hợp lệ.")));
        }
      });
    }
  );

  const now = Date.now();
  const sessionId = crypto.randomUUID();
  const session: ResolvedVideoSession = {
    ...resolved,
    sessionId,
    createdAt: now,
    expiresAt: now + RESOLVE_TTL_MS,
  };
  getResolvedStore().set(sessionId, session);
  getResolvedByUrlStore().set(url, sessionId);
  try {
    fs.writeFileSync(getSessionMetaFile(sessionId), JSON.stringify(session), "utf-8");
  } catch {
    // ignore
  }

  return toPublicVideoInfo(session, false, Date.now() - startedAt);
}
