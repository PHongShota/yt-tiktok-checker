import { extractTikTokHandleFromUrl, normalizeTikTokUrl } from "./serper";
import type { KeywordLayers, RawTikTokCandidate, YouTubeMetadata } from "./types";

const APIFY_ACTOR_ID = "clockworks~tiktok-scraper";

interface ApifyTikTokItem {
  id?: string;
  text?: string;
  desc?: string;
  webVideoUrl?: string;
  videoUrl?: string;
  url?: string;
  playCount?: number;
  diggCount?: number;
  createTimeISO?: string;
  createTime?: number;
  searchQuery?: string;
  authorMeta?: {
    name?: string;
    nickName?: string;
    uniqueId?: string;
  };
  author?: string;
  error?: string;
  errorDescription?: string;
}

export interface ApifyQueryEntry {
  layer: 1 | 2 | 3 | 4;
  query: string;
}

/**
 * Làm sạch nhẹ nhưng GIỮ NGUYÊN dấu nháy đơn trong từ viết tắt (Don't, wasn't, Can't...)
 * để không làm sai kết quả tìm kiếm chính xác của TikTok.
 */
function cleanTikTokQuery(raw: string): string {
  return raw
    .replace(/["“”?!,;()[\]{}\r\n]+/g, " ")
    .replace(/[‘’]/g, "'")
    .replace(/(^|\s)'+|'+(\s|$)/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Chọn bộ lọc thời gian Apify (searchDatePosted) dựa theo ngày đăng video YouTube gốc:
 * "1"=24h, "2"=7 ngày, "3"=30 ngày, "4"=3 tháng, "5"=6 tháng, "0"=mọi lúc.
 */
function pickDynamicDateFilter(youtube: YouTubeMetadata): string {
  let hours = youtube.hoursSinceUpload;
  if (hours === null && youtube.uploadDate) {
    const ts = Date.parse(`${youtube.uploadDate}T00:00:00Z`);
    if (!Number.isNaN(ts)) {
      hours = Math.max(0, (Date.now() - ts) / (1000 * 3600));
    }
  }
  if (hours === null) return "3"; // mặc định 30 ngày nếu không rõ ngày đăng
  if (hours <= 24 * 7) return "2"; // 7 ngày gần nhất
  if (hours <= 24 * 30) return "3"; // 30 ngày gần nhất
  if (hours <= 24 * 90) return "4"; // 3 tháng gần nhất
  if (hours <= 24 * 180) return "5"; // 6 tháng gần nhất
  return "0"; // video cũ > 6 tháng
}

function isPostedAfterYouTubeUpload(
  tikTokISO: string | undefined,
  youtubeUploadDate: string | null
): boolean | undefined {
  if (!tikTokISO || !youtubeUploadDate) return undefined;
  const tikTokMs = Date.parse(tikTokISO);
  const ytMs = Date.parse(`${youtubeUploadDate}T00:00:00Z`);
  if (Number.isNaN(tikTokMs) || Number.isNaN(ytMs)) return undefined;
  // Dung sai 36 giờ cho chênh lệch múi giờ
  return tikTokMs >= ytMs - 36 * 60 * 60 * 1000;
}

async function runApifyActor(
  apiToken: string,
  payload: Record<string, unknown>
): Promise<ApifyTikTokItem[]> {
  const endpoint = `https://api.apify.com/v2/actors/${APIFY_ACTOR_ID}/run-sync-get-dataset-items?timeout=95&memory=1024`;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 100_000);

  let res: Response;
  try {
    res = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiToken.trim()}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timeoutId);
    if (err instanceof Error && err.name === "AbortError") {
      throw new Error("Apify TikTok Scraper quá thời gian chờ (100s). Hãy thử lại sau vài giây.");
    }
    throw new Error(
      `Không thể kết nối Apify API: ${err instanceof Error ? err.message : String(err)}`
    );
  } finally {
    clearTimeout(timeoutId);
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    if (res.status === 401) {
      throw new Error("Apify API Token không hợp lệ. Hãy kiểm tra lại trong Cài đặt.");
    }
    if (res.status === 402 || res.status === 403) {
      throw new Error(
        "Tài khoản Apify đã hết hạn mức miễn phí ($5/tháng) hoặc không có quyền chạy clockworks/tiktok-scraper."
      );
    }
    throw new Error(`Lỗi Apify API (HTTP ${res.status}): ${errText.slice(0, 220)}`);
  }

  const rawItems = (await res.json()) as unknown;
  return Array.isArray(rawItems) ? (rawItems as ApifyTikTokItem[]) : [];
}

function parseApifyItems(
  rawItems: ApifyTikTokItem[],
  queryToLayer: Map<string, 1 | 2 | 3 | 4>,
  defaultQuery: string,
  youtubeUploadDate: string | null,
  trackLabel: "REUP_RECENT" | "TOP_ALLTIME"
): { candidate: RawTikTokCandidate; rank: number }[] {
  const out: { candidate: RawTikTokCandidate; rank: number }[] = [];
  const rankCounter = new Map<string, number>();

  for (const raw of rawItems) {
    if (!raw || typeof raw !== "object" || raw.error) continue;

    const handleRaw =
      raw.authorMeta?.name ||
      raw.authorMeta?.uniqueId ||
      (typeof raw.author === "string" ? raw.author : "");
    const nickName = raw.authorMeta?.nickName?.trim() || null;

    let rawUrl = raw.webVideoUrl || raw.videoUrl || raw.url || "";
    if (!rawUrl && handleRaw && raw.id) {
      rawUrl = `https://www.tiktok.com/@${handleRaw.replace(/^@/, "")}/video/${raw.id}`;
    }
    if (!rawUrl) continue;

    const normalized = normalizeTikTokUrl(rawUrl);
    if (!normalized) continue;

    const authorHandle = handleRaw
      ? `@${handleRaw.replace(/^@/, "")}`
      : extractTikTokHandleFromUrl(normalized);

    const matchedQuery = String(raw.searchQuery ?? "").trim();
    const qKey = matchedQuery.toLowerCase() || "__default__";
    const rank = (rankCounter.get(qKey) ?? 0) + 1;
    rankCounter.set(qKey, rank);

    const playCount = typeof raw.playCount === "number" ? raw.playCount : undefined;
    const diggCount = typeof raw.diggCount === "number" ? raw.diggCount : undefined;
    let createTimeISO = raw.createTimeISO;
    if (!createTimeISO && typeof raw.createTime === "number" && raw.createTime > 0) {
      createTimeISO = new Date(raw.createTime * 1000).toISOString();
    }

    const isAfterYt = isPostedAfterYouTubeUpload(createTimeISO, youtubeUploadDate);
    const caption = String(raw.text ?? raw.desc ?? "").replace(/\s+/g, " ").trim();
    const layer = queryToLayer.get(matchedQuery.toLowerCase()) ?? 1;

    const displayAuthor =
      nickName && authorHandle && nickName.toLowerCase() !== authorHandle.slice(1).toLowerCase()
        ? `${nickName} (${authorHandle})`
        : authorHandle ?? nickName ?? "TikTok Creator";

    const titleLine = caption
      ? caption.slice(0, 130)
      : `Clip của ${displayAuthor} (Top #${rank} TikTok)`;

    const snippetParts: string[] = [];
    if (caption) snippetParts.push(caption.slice(0, 280));
    snippetParts.push(
      trackLabel === "REUP_RECENT"
        ? `[Săn Reup mới #${rank} cho: "${matchedQuery || defaultQuery}"]`
        : `[Top All-time #${rank} cho: "${matchedQuery || defaultQuery}"]`
    );
    if (nickName) snippetParts.push(`[Tên hiển thị: ${nickName}]`);
    if (typeof playCount === "number") snippetParts.push(`[Views: ${playCount.toLocaleString("en-US")}]`);
    if (typeof diggCount === "number") snippetParts.push(`[Likes: ${diggCount.toLocaleString("en-US")}]`);
    if (createTimeISO) snippetParts.push(`[Đăng ngày: ${createTimeISO.slice(0, 10)}]`);

    out.push({
      candidate: {
        url: normalized,
        title: titleLine,
        snippet: snippetParts.join(" "),
        authorHandle,
        authorNickName: nickName,
        matchedLayer: layer,
        queryUsed: matchedQuery || defaultQuery,
        playCount,
        diggCount,
        createTimeISO,
        isPostedAfterYouTube: isAfterYt,
        isRecentReupTrack: trackLabel === "REUP_RECENT",
        source: "apify",
      },
      rank,
    });
  }

  return out;
}

/**
 * Thuật toán Săn Reup 2 Luồng Song Song (Dual-Track):
 * - Luồng A (Recent Reup Hunter): Lọc đúng cửa sổ thời gian từ ngày đăng YouTube (7 ngày / 30 ngày...)
 *   với NGUYÊN VĂN tiêu đề YouTube gốc + từ khóa Part 1 -> tóm sạch kênh reup mới dù chỉ 5-10 tim!
 * - Luồng B (Top All-time): Giữ nguyên tìm kiếm Top toàn thời gian để xem các clip cũ/viral cùng chủ đề.
 */
export async function searchTikTokWithApify(
  apiToken: string,
  keywords: KeywordLayers,
  youtube: YouTubeMetadata
): Promise<{
  candidates: RawTikTokCandidate[];
  queriesExecuted: number;
}> {
  if (!apiToken.trim()) {
    throw new Error("Chưa cấu hình APIFY_API_TOKEN. Hãy mở Cài đặt để dán token Apify.");
  }

  // Luôn ưu tiên NGUYÊN VĂN tiêu đề YouTube gốc (chỉ bỏ ký tự thừa, giữ nguyên Don't/wasn't)
  const exactOriginalTitle = cleanTikTokQuery(youtube.title) || cleanTikTokQuery(keywords.layer1[0] || "");
  const partQuery = cleanTikTokQuery(keywords.layer3[0] || "");
  const altQuery = cleanTikTokQuery(keywords.layer2[0] || keywords.layer1[1] || "");

  const trackAQueries: ApifyQueryEntry[] = [];
  if (exactOriginalTitle) trackAQueries.push({ layer: 1, query: exactOriginalTitle });
  if (partQuery && partQuery.toLowerCase() !== exactOriginalTitle.toLowerCase()) {
    trackAQueries.push({ layer: 3, query: partQuery });
  }

  const trackBQueries: ApifyQueryEntry[] = [];
  if (exactOriginalTitle) trackBQueries.push({ layer: 1, query: exactOriginalTitle });
  if (altQuery && altQuery.toLowerCase() !== exactOriginalTitle.toLowerCase()) {
    trackBQueries.push({ layer: 2, query: altQuery });
  }

  const queryToLayer = new Map<string, 1 | 2 | 3 | 4>();
  for (const e of [...trackAQueries, ...trackBQueries]) {
    queryToLayer.set(e.query.toLowerCase(), e.layer);
  }

  const dynamicDateFilter = pickDynamicDateFilter(youtube);
  const runRecentTrack = dynamicDateFilter !== "0" && trackAQueries.length > 0;

  const baseOpts = {
    shouldDownloadVideos: false,
    shouldDownloadCovers: false,
    shouldDownloadSubtitles: false,
    shouldDownloadSlideshowImages: false,
    proxyConfiguration: {
      useApifyProxy: true,
    },
  };

  // Chạy song song cả 2 luồng để không tăng thời gian chờ!
  const tasks: Promise<ApifyTikTokItem[]>[] = [];
  if (runRecentTrack) {
    tasks.push(
      runApifyActor(apiToken, {
        ...baseOpts,
        searchQueries: trackAQueries.map((q) => q.query),
        searchSection: "/video",
        searchSorting: "0",
        searchDatePosted: dynamicDateFilter,
        resultsPerPage: 16,
      })
    );
  }

  tasks.push(
    runApifyActor(apiToken, {
      ...baseOpts,
      searchQueries: trackBQueries.map((q) => q.query),
      searchSection: "",
      resultsPerPage: 12,
    })
  );

  const settled = await Promise.allSettled(tasks);

  let recentRaw: ApifyTikTokItem[] = [];
  let topRaw: ApifyTikTokItem[] = [];

  if (runRecentTrack) {
    const s0 = settled[0];
    const s1 = settled[1];
    if (s0.status === "rejected" && s1.status === "rejected") {
      throw s0.reason;
    }
    if (s0.status === "fulfilled") recentRaw = s0.value;
    if (s1.status === "fulfilled") topRaw = s1.value;
  } else {
    const s0 = settled[0];
    if (s0.status === "rejected") throw s0.reason;
    topRaw = s0.value;
  }

  const recentParsed = parseApifyItems(
    recentRaw,
    queryToLayer,
    exactOriginalTitle,
    youtube.uploadDate,
    "REUP_RECENT"
  );
  const topParsed = parseApifyItems(
    topRaw,
    queryToLayer,
    exactOriginalTitle,
    youtube.uploadDate,
    "TOP_ALLTIME"
  );

  // Tách riêng suất để Luồng A (Reup mới đăng sau YouTube) KHÔNG BAO GIỜ bị Luồng B đè mất!
  const seen = new Set<string>();
  const finalCandidates: RawTikTokCandidate[] = [];

  // 1. Ưu tiên tối đa 18 suất đầu cho các clip mới đăng SAU ngày đăng YouTube (đặc trị kênh reup 5-10 tim!)
  const recentAfterYt = recentParsed
    .filter((x) => x.candidate.isPostedAfterYouTube !== false)
    .sort((a, b) => {
      if (a.candidate.matchedLayer !== b.candidate.matchedLayer) {
        return a.candidate.matchedLayer - b.candidate.matchedLayer;
      }
      return a.rank - b.rank;
    });

  for (const item of recentAfterYt) {
    if (seen.has(item.candidate.url)) continue;
    seen.add(item.candidate.url);
    finalCandidates.push(item.candidate);
    if (finalCandidates.length >= 18) break;
  }

  // 2. Bổ sung thêm các clip từ Luồng B (Top Search toàn thời gian) lên đủ tối đa 30 clip
  const topSorted = topParsed.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    return a.candidate.matchedLayer - b.candidate.matchedLayer;
  });

  for (const item of topSorted) {
    if (seen.has(item.candidate.url)) continue;
    seen.add(item.candidate.url);
    finalCandidates.push(item.candidate);
    if (finalCandidates.length >= 30) break;
  }

  const queriesExecuted =
    (runRecentTrack ? trackAQueries.length : 0) + trackBQueries.length;

  return {
    candidates: finalCandidates,
    queriesExecuted,
  };
}
