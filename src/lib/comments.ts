import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { resolvePythonExecutable } from "./downloader";
import { getRuntimeConfig } from "./env";
import { extractYouTubeVideoId } from "./youtube";

const execFileAsync = promisify(execFile);

export interface RawYouTubeComment {
  text: string;
  likeCount: number;
  author?: string;
  isPinned?: boolean;
}

export interface FormattedTopComment {
  likeCount: number;
  likeLabel: string;
  text: string;
  hasTimestamp: boolean;
  firstTimestamp: string | null;
  line: string;
}

export interface TopCommentsResult {
  videoId: string;
  title: string;
  source: "youtube-api" | "yt-dlp";
  totalCount: number;
  timestampedCount: number;
  comments: FormattedTopComment[];
  plainText: string;
  fileName: string;
  fetchedAt: number;
}

const COMMENTS_CACHE_TTL_MS = 15 * 60 * 1000;
const TIMESTAMP_REGEX = /\b(?:[0-5]?\d:)?[0-5]?\d:[0-5]\d\b/;

declare global {
  // eslint-disable-next-line no-var
  var __ytCheckerCommentsCache: Map<string, { data: TopCommentsResult; expiresAt: number }> | undefined;
}

function getCommentsCache(): Map<string, { data: TopCommentsResult; expiresAt: number }> {
  if (!globalThis.__ytCheckerCommentsCache) {
    globalThis.__ytCheckerCommentsCache = new Map();
  }
  return globalThis.__ytCheckerCommentsCache;
}

export function formatLikeCountCompact(likes: number): string {
  const n = Math.max(0, Math.floor(Number(likes) || 0));
  if (n >= 1_000_000) {
    const val = (n / 1_000_000).toFixed(1).replace(/\.0$/, "");
    return `${val}M`;
  }
  if (n >= 1_000) {
    const val = (n / 1_000).toFixed(1).replace(/\.0$/, "");
    return `${val}K`;
  }
  return String(n);
}

function sanitizeSingleLineComment(raw: string): string {
  return String(raw || "")
    .replace(/\r?\n+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function sanitizeSafeFileName(title: string, videoId: string): string {
  const cleaned = String(title || "")
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, "")
    .replace(/\s+/g, "_")
    .trim()
    .slice(0, 64);
  return cleaned ? `${cleaned}_${videoId}_top_comments.txt` : `${videoId}_top_comments.txt`;
}

export function formatAndRankComments(
  rawList: RawYouTubeComment[],
  limit = 200
): { comments: FormattedTopComment[]; plainText: string; timestampedCount: number } {
  const seen = new Set<string>();
  const normalized: FormattedTopComment[] = [];

  for (const item of rawList) {
    const text = sanitizeSingleLineComment(item.text);
    if (!text) continue;
    const dedupKey = text.toLowerCase();
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);

    const likeCount = Math.max(0, Math.floor(Number(item.likeCount) || 0));
    const likeLabel = formatLikeCountCompact(likeCount);
    const tsMatch = text.match(TIMESTAMP_REGEX);
    const hasTimestamp = Boolean(tsMatch);
    const firstTimestamp = tsMatch ? tsMatch[0] : null;
    const suffix = likeCount === 1 ? "like" : "likes";
    const line = `[${likeLabel} ${suffix}] ${text}`;

    normalized.push({
      likeCount,
      likeLabel,
      text,
      hasTimestamp,
      firstTimestamp,
      line,
    });
  }

  // Ưu tiên đẩy các comment có mốc thời gian MM:SS lên đầu, trong mỗi nhóm sắp xếp giảm dần theo like_count
  normalized.sort((a, b) => {
    if (a.hasTimestamp !== b.hasTimestamp) {
      return a.hasTimestamp ? -1 : 1;
    }
    return b.likeCount - a.likeCount;
  });

  const capped = normalized.slice(0, Math.max(1, limit));
  const timestampedCount = capped.filter((c) => c.hasTimestamp).length;
  const plainText = capped.map((c) => c.line).join("\n");

  return {
    comments: capped,
    plainText,
    timestampedCount,
  };
}

async function fetchCommentsViaYouTubeApi(
  videoId: string,
  apiKey: string,
  limit: number
): Promise<{ title: string; comments: RawYouTubeComment[] } | null> {
  if (!apiKey) return null;

  const comments: RawYouTubeComment[] = [];
  let pageToken = "";
  const maxPages = Math.min(3, Math.ceil(limit / 100));

  for (let page = 0; page < maxPages && comments.length < limit; page++) {
    const params = new URLSearchParams({
      part: "snippet",
      videoId,
      order: "relevance",
      maxResults: String(Math.min(100, limit - comments.length)),
      textFormat: "plainText",
      key: apiKey,
    });
    if (pageToken) params.set("pageToken", pageToken);

    const res = await fetch(
      `https://www.googleapis.com/youtube/v3/commentThreads?${params.toString()}`,
      { signal: AbortSignal.timeout(12_000) }
    );
    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      // Nếu video tắt bình luận thì ném lỗi rõ ràng để không mất công gọi yt-dlp
      if (errBody.includes("commentsDisabled")) {
        throw new Error("Video YouTube này đã tắt tính năng bình luận.");
      }
      return null;
    }

    const data = (await res.json()) as {
      nextPageToken?: string;
      items?: Array<{
        snippet?: {
          topLevelComment?: {
            snippet?: {
              textDisplay?: string;
              textOriginal?: string;
              likeCount?: number;
              authorDisplayName?: string;
            };
          };
        };
      }>;
    };

    const items = Array.isArray(data.items) ? data.items : [];
    for (const item of items) {
      const sn = item?.snippet?.topLevelComment?.snippet;
      const text = sn?.textOriginal ?? sn?.textDisplay ?? "";
      if (!text.trim()) continue;
      comments.push({
        text,
        likeCount: Number(sn?.likeCount) || 0,
        author: sn?.authorDisplayName || "",
      });
    }

    if (!data.nextPageToken || items.length === 0) break;
    pageToken = data.nextPageToken;
  }

  // Lấy nhanh tiêu đề video bằng oEmbed (không tốn thêm quota API)
  let title = "";
  try {
    const oRes = await fetch(
      `https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}&format=json`,
      { signal: AbortSignal.timeout(5_000) }
    );
    if (oRes.ok) {
      const oData = (await oRes.json()) as { title?: string };
      title = String(oData.title || "").trim();
    }
  } catch {
    // ignore optional title lookup
  }

  return { title, comments };
}

async function fetchCommentsViaYtDlp(
  videoId: string,
  limit: number
): Promise<{ title: string; comments: RawYouTubeComment[] }> {
  const pythonExe = resolvePythonExecutable();
  const scriptPath = path.join(process.cwd(), "scripts", "fetch_comments.py");
  const canonicalUrl = `https://www.youtube.com/watch?v=${videoId}`;

  const { stdout } = await execFileAsync(
    pythonExe,
    [scriptPath, canonicalUrl, String(limit)],
    {
      cwd: process.cwd(),
      timeout: 75_000,
      maxBuffer: 25 * 1024 * 1024,
      windowsHide: true,
    }
  );

  const lines = String(stdout || "")
    .trim()
    .split(/\r?\n/)
    .filter(Boolean);
  const lastJsonLine = lines[lines.length - 1] || "{}";
  const parsed = JSON.parse(lastJsonLine) as {
    ok?: boolean;
    error?: string;
    title?: string;
    comments?: RawYouTubeComment[];
  };

  if (!parsed.ok) {
    throw new Error(parsed.error || "yt-dlp không thể trích xuất bình luận cho video này.");
  }

  return {
    title: String(parsed.title || "").trim(),
    comments: Array.isArray(parsed.comments) ? parsed.comments : [],
  };
}

export async function fetchYouTubeTopComments(
  rawUrl: string,
  options?: { limit?: number; forceRefresh?: boolean; fallbackTitle?: string }
): Promise<TopCommentsResult> {
  const videoId = extractYouTubeVideoId(rawUrl);
  if (!videoId) {
    throw new Error("Link chưa đúng định dạng YouTube (watch, shorts, youtu.be).");
  }

  const limit = Math.max(20, Math.min(300, Number(options?.limit) || 200));
  const cacheKey = `${videoId}:${limit}`;
  const cache = getCommentsCache();

  if (!options?.forceRefresh) {
    const cached = cache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.data;
    }
  }

  const cfg = getRuntimeConfig();
  let source: "youtube-api" | "yt-dlp" = "yt-dlp";
  let title = options?.fallbackTitle?.trim() || "";
  let rawComments: RawYouTubeComment[] = [];

  // Tầng 1: YouTube Data API v3 (nếu có key) -> siêu nhanh ~0.6s cho 200 top-level comments
  if (cfg.youtubeApiKey) {
    try {
      const apiRes = await fetchCommentsViaYouTubeApi(videoId, cfg.youtubeApiKey, limit);
      if (apiRes && apiRes.comments.length > 0) {
        source = "youtube-api";
        if (apiRes.title) title = apiRes.title;
        rawComments = apiRes.comments;
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes("tắt tính năng bình luận")) {
        throw err;
      }
      // Hết quota hoặc lỗi mạng -> tự rơi xuống yt-dlp không cần API key!
    }
  }

  // Tầng 2: yt-dlp --write-comments --skip-download --extractor-args "youtube:comment_sort=top;max_comments=200,200,0,0"
  if (rawComments.length === 0) {
    const ytdlpRes = await fetchCommentsViaYtDlp(videoId, limit);
    source = "yt-dlp";
    if (ytdlpRes.title) title = ytdlpRes.title;
    rawComments = ytdlpRes.comments;
  }

  if (rawComments.length === 0) {
    throw new Error("Không tìm thấy bình luận công khai nào trên video YouTube này.");
  }

  const { comments, plainText, timestampedCount } = formatAndRankComments(rawComments, limit);
  const result: TopCommentsResult = {
    videoId,
    title: title || `YouTube_${videoId}`,
    source,
    totalCount: comments.length,
    timestampedCount,
    comments,
    plainText,
    fileName: sanitizeSafeFileName(title, videoId),
    fetchedAt: Date.now(),
  };

  cache.set(cacheKey, { data: result, expiresAt: Date.now() + COMMENTS_CACHE_TTL_MS });
  if (cache.size > 40) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey) cache.delete(oldestKey);
  }

  return result;
}
