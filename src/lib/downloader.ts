import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DownloadQuality, DownloadStreamEvent } from "./types";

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
}

function getDownloadStore(): Map<string, PreparedDownloadEntry> {
  if (!globalThis.__ytCheckerDownloadStore) {
    globalThis.__ytCheckerDownloadStore = new Map();
  }
  return globalThis.__ytCheckerDownloadStore;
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
