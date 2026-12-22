import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { getRuntimeConfig } from "./env";
import type { YouTubeMetadata } from "./types";

const execFileAsync = promisify(execFile);

export function extractYouTubeVideoId(rawInput: string): string | null {
  const trimmed = rawInput.trim();
  if (!trimmed) return null;

  if (/^[A-Za-z0-9_-]{11}$/.test(trimmed)) {
    return trimmed;
  }

  const patterns = [
    /(?:v=|\/v\/|\/embed\/|\/shorts\/|\/live\/|youtu\.be\/)([A-Za-z0-9_-]{11})/,
  ];

  for (const pattern of patterns) {
    const match = trimmed.match(pattern);
    if (match?.[1]) {
      return match[1];
    }
  }

  return null;
}

export function parseBatchYouTubeInputs(rawText: string): {
  raw: string;
  videoId: string | null;
  canonicalUrl: string | null;
}[] {
  const lines = rawText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const seenIds = new Set<string>();
  const items: { raw: string; videoId: string | null; canonicalUrl: string | null }[] = [];

  for (const line of lines) {
    const videoId = extractYouTubeVideoId(line);
    if (videoId) {
      if (seenIds.has(videoId)) continue;
      seenIds.add(videoId);
      items.push({
        raw: line,
        videoId,
        canonicalUrl: `https://www.youtube.com/watch?v=${videoId}`,
      });
    } else {
      items.push({
        raw: line,
        videoId: null,
        canonicalUrl: null,
      });
    }
  }

  return items;
}

function resolvePythonExecutable(): string {
  if (process.env.PYTHON_BIN && fs.existsSync(process.env.PYTHON_BIN)) {
    return process.env.PYTHON_BIN;
  }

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

function detectOfficialTikTokFromDescription(description: string): {
  handle: string | null;
  url: string | null;
} {
  if (!description) return { handle: null, url: null };

  const m1 = description.match(/https?:\/\/(?:www\.|m\.)?tiktok\.com\/@([A-Za-z0-9_.]{2,30})/i);
  if (m1?.[1]) {
    const handle = m1[1].replace(/\.+$/, "");
    return { handle: `@${handle}`, url: `https://www.tiktok.com/@${handle}` };
  }

  const m2 = description.match(/(?:tiktok|tik\s*tok)\s*[:\-–|]\s*@?([A-Za-z0-9_.]{2,30})/i);
  if (m2?.[1]) {
    const candidate = m2[1].replace(/\.+$/, "");
    const skip = new Set(["http", "https", "www", "com", "vm", "vt", "tiktok", "link"]);
    if (!skip.has(candidate.toLowerCase())) {
      return { handle: `@${candidate}`, url: `https://www.tiktok.com/@${candidate}` };
    }
  }

  const m3 = description.match(/(https?:\/\/(?:vm|vt)\.tiktok\.com\/[A-Za-z0-9]+\/?)/i);
  if (m3?.[1]) {
    return { handle: null, url: m3[1] };
  }

  return { handle: null, url: null };
}

function parseIso8601Duration(dur?: string): number {
  if (!dur) return 0;
  const m = dur.trim().match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/);
  if (!m) return 0;
  return (
    Number(m[1] ?? 0) * 3600 +
    Number(m[2] ?? 0) * 60 +
    Number(m[3] ?? 0)
  );
}

async function fetchTranscriptOnlyFast(canonicalUrl: string): Promise<{
  hasTranscript: boolean;
  transcriptLanguage: string | null;
  transcriptSource: "manual" | "auto" | "yt-dlp" | "none";
  hook15s: string;
  intro60s: string;
  summaryExcerpt: string;
  fullTranscript: string;
}> {
  const empty = {
    hasTranscript: false,
    transcriptLanguage: null,
    transcriptSource: "none" as const,
    hook15s: "",
    intro60s: "",
    summaryExcerpt: "",
    fullTranscript: "",
  };
  try {
    const scriptPath = path.join(process.cwd(), "scripts", "extract_youtube.py");
    const pythonBin = resolvePythonExecutable();
    const { stdout } = await execFileAsync(
      pythonBin,
      [scriptPath, canonicalUrl, "--transcript-only"],
      {
        timeout: 4_500,
        maxBuffer: 2 * 1024 * 1024,
        env: {
          ...process.env,
          PYTHONIOENCODING: "utf-8",
        },
      }
    );
    const lines = stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const jsonLine = [...lines].reverse().find((l) => l.startsWith("{"));
    if (!jsonLine) return empty;
    const parsed = JSON.parse(jsonLine) as Partial<typeof empty>;
    return {
      hasTranscript: Boolean(parsed.hasTranscript),
      transcriptLanguage: parsed.transcriptLanguage ?? null,
      transcriptSource: parsed.transcriptSource ?? "none",
      hook15s: parsed.hook15s ?? "",
      intro60s: parsed.intro60s ?? "",
      summaryExcerpt: parsed.summaryExcerpt ?? "",
      fullTranscript: parsed.fullTranscript ?? "",
    };
  } catch {
    return empty;
  }
}

async function fetchYouTubeMetadataDirectNode(
  videoId: string,
  canonicalUrl: string,
  apiKey: string
): Promise<YouTubeMetadata | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 7_000);
  try {
    const apiUrl = `https://www.googleapis.com/youtube/v3/videos?part=snippet,statistics,contentDetails&id=${encodeURIComponent(videoId)}&key=${encodeURIComponent(apiKey)}`;
    // Chạy song song YouTube Data API v3 (~0.25s) và lấy phụ đề nhanh (timeout tối đa 4.5s)!
    const [apiRes, transcriptData] = await Promise.all([
      fetch(apiUrl, {
        headers: { "User-Agent": "Mozilla/5.0" },
        signal: controller.signal,
      }),
      fetchTranscriptOnlyFast(canonicalUrl),
    ]);

    if (!apiRes.ok) return null;
    const data = (await apiRes.json()) as {
      items?: {
        snippet?: {
          title?: string;
          channelTitle?: string;
          channelId?: string;
          publishedAt?: string;
          description?: string;
          tags?: string[];
          thumbnails?: {
            high?: { url?: string };
            medium?: { url?: string };
          };
        };
        statistics?: { viewCount?: string };
        contentDetails?: { duration?: string };
      }[];
    };

    const item = data.items?.[0];
    if (!item?.snippet?.title) return null;

    const snip = item.snippet;
    const stats = item.statistics ?? {};
    const pubAt = snip.publishedAt ?? "";
    let uploadDate: string | null = null;
    let hoursSinceUpload: number | null = null;
    let isNewerThan48h = false;

    if (pubAt) {
      const ts = Date.parse(pubAt);
      if (!Number.isNaN(ts)) {
        uploadDate = new Date(ts).toISOString().slice(0, 10);
        hoursSinceUpload = Math.round(Math.max(0, (Date.now() - ts) / (1000 * 3600)) * 10) / 10;
        isNewerThan48h = hoursSinceUpload < 48;
      }
    }

    const description = String(snip.description ?? "");
    const official = detectOfficialTikTokFromDescription(description);
    const thumbnail =
      snip.thumbnails?.high?.url ||
      snip.thumbnails?.medium?.url ||
      `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;

    return {
      videoId,
      url: canonicalUrl,
      title: String(snip.title),
      channel: String(snip.channelTitle ?? ""),
      channelUrl: snip.channelId ? `https://www.youtube.com/channel/${snip.channelId}` : null,
      uploadDate,
      hoursSinceUpload,
      isNewerThan48h,
      viewCount: Number(stats.viewCount ?? 0) || 0,
      duration: parseIso8601Duration(item.contentDetails?.duration),
      thumbnail,
      description: description.slice(0, 2500),
      tags: Array.isArray(snip.tags) ? snip.tags.slice(0, 15).map(String) : [],
      chapters: [],
      officialTikTokHandle: official.handle,
      officialTikTokUrl: official.url,
      ...transcriptData,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function extractYouTubeData(videoIdOrUrl: string): Promise<YouTubeMetadata> {
  const videoId = extractYouTubeVideoId(videoIdOrUrl);
  if (!videoId) {
    throw new Error(`Link YouTube không hợp lệ: ${videoIdOrUrl}`);
  }

  const canonicalUrl = `https://www.youtube.com/watch?v=${videoId}`;
  const runtimeCfg = getRuntimeConfig();

  // Đường siêu tốc (~0.3–4.5s): gọi thẳng YouTube Data API v3 bằng Node.js khi đã có YOUTUBE_API_KEY
  if (runtimeCfg.youtubeApiKey) {
    const fastMeta = await fetchYouTubeMetadataDirectNode(
      videoId,
      canonicalUrl,
      runtimeCfg.youtubeApiKey
    );
    if (fastMeta) {
      return fastMeta;
    }
  }

  const scriptPath = path.join(process.cwd(), "scripts", "extract_youtube.py");
  const pythonBin = resolvePythonExecutable();

  try {
    const { stdout } = await execFileAsync(pythonBin, [scriptPath, canonicalUrl], {
      timeout: 60_000,
      maxBuffer: 4 * 1024 * 1024,
      env: {
        ...process.env,
        ...(runtimeCfg.youtubeApiKey ? { YOUTUBE_API_KEY: runtimeCfg.youtubeApiKey } : {}),
        PYTHONIOENCODING: "utf-8",
      },
    });

    const lines = stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const jsonLine = [...lines].reverse().find((l) => l.startsWith("{")) ?? stdout.trim();
    const parsed = JSON.parse(jsonLine) as YouTubeMetadata & { error?: string };
    if (parsed.error) {
      throw new Error(parsed.error);
    }
    return parsed;
  } catch (err: unknown) {
    if (err && typeof err === "object" && "stdout" in err) {
      const stdout = String((err as { stdout?: string }).stdout ?? "").trim();
      if (stdout.startsWith("{")) {
        try {
          const parsed = JSON.parse(stdout) as { error?: string };
          if (parsed.error) {
            throw new Error(parsed.error);
          }
        } catch (parseErr) {
          if (parseErr instanceof Error && parseErr.message !== stdout) {
            throw parseErr;
          }
        }
      }
    }
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Lỗi trích xuất YouTube (${videoId}): ${msg}`);
  }
}
