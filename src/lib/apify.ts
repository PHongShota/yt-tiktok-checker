import { extractTikTokHandleFromUrl, normalizeTikTokUrl } from "./serper";
import type { KeywordLayers, RawTikTokCandidate, YouTubeMetadata } from "./types";

const CLOCKWORKS_ACTOR_ID = "clockworks~tiktok-scraper";
const NOVI_ACTOR_ID = "novi~advanced-search-tiktok-api";

// Lưu tạm các token Apify đã hết hạn mức ($5/tháng) trong bộ nhớ (tự hết hạn sau 6 giờ)
// để các lần quét sau nhảy thẳng sang tài khoản còn tiền mà không mất thời gian gọi lại key đã cạn.
const EXHAUSTED_TTL_MS = 6 * 60 * 60 * 1000;
const exhaustedApifyTokens = new Map<string, number>();

export function resetExhaustedApifyTokens(): void {
  exhaustedApifyTokens.clear();
}

function isTokenMarkedExhausted(token: string): boolean {
  const ts = exhaustedApifyTokens.get(token);
  if (!ts) return false;
  if (Date.now() - ts > EXHAUSTED_TTL_MS) {
    exhaustedApifyTokens.delete(token);
    return false;
  }
  return true;
}

function isApifyQuotaOrAuthError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err ?? "")).toLowerCase();
  return (
    msg.includes("hết hạn mức") ||
    msg.includes("không hợp lệ") ||
    msg.includes("chưa có quyền") ||
    msg.includes("http 401") ||
    msg.includes("http 402") ||
    msg.includes("http 403") ||
    msg.includes("402") ||
    msg.includes("403")
  );
}

interface ApifySubtitleLink {
  language?: string;
  downloadLink?: string;
  tiktokLink?: string;
}

interface ApifyTikTokItem {
  id?: string;
  aweme_id?: string;
  text?: string;
  desc?: string;
  title?: string;
  share_url?: string;
  postPage?: string;
  webVideoUrl?: string;
  videoUrl?: string;
  url?: string;
  playCount?: number;
  views?: number;
  diggCount?: number;
  likes?: number;
  statistics?: {
    play_count?: number;
    digg_count?: number;
    comment_count?: number;
    share_count?: number;
  };
  createTimeISO?: string;
  createTime?: number;
  create_time?: number;
  uploadedAt?: string | number;
  uploadedAtFormatted?: string;
  searchQuery?: string;
  searchKeyword?: string;
  keyword?: string;
  __search_terms?:
    | string
    | {
        keyword?: string;
        keywords?: string | string[];
      };
  covers?: string[];
  video?: {
    cover?: string | { url_list?: string[] };
    origin_cover?: string | { url_list?: string[] };
    thumbnail?: string;
    url?: string;
  };
  videoMeta?: {
    coverUrl?: string;
    originalCoverUrl?: string;
    subtitleLinks?: ApifySubtitleLink[];
  };
  channel?: {
    username?: string;
    name?: string;
    nickname?: string;
  };
  authorMeta?: {
    name?: string;
    nickName?: string;
    uniqueId?: string;
  };
  author?:
    | string
    | {
        unique_id?: string;
        uniqueId?: string;
        nickname?: string;
        name?: string;
      };
  error?: string;
  errorDescription?: string;
}

type NoviPublishTime =
  | "ALL_TIME"
  | "YESTERDAY"
  | "WEEK"
  | "MONTH"
  | "THREE_MONTH"
  | "SIX_MONTH";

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
 * Phát hiện nhanh ngôn ngữ để chọn vùng tìm kiếm TikTok (VN cho tiếng Việt, US cho tiếng Anh/quốc tế).
 */
function detectProxyCountry(title: string): "VN" | "US" {
  const hasViDiacritics = /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i.test(
    title
  );
  return hasViDiacritics ? "VN" : "US";
}

/**
 * Sinh nhanh biến thể đảo trật tự từ tự nhiên cho tiêu đề câu hỏi tiếng Anh
 * (VD: "why was vegeta forgiven but sasuke wasn't" -> "why vegeta was forgiven but sasuke wasn't")
 * vì dân reup rất hay ghi chữ trên video theo trật tự khẳng định này!
 */
function buildNaturalOrderVariant(cleanTitle: string): string {
  const m = cleanTitle.match(/^(why|how)\s+(was|were|is|are)\s+([a-z0-9'’-]+)\s+(.+)$/i);
  if (m) {
    return `${m[1]} ${m[3]} ${m[2]} ${m[4]}`.replace(/\s+/g, " ").trim();
  }
  return "";
}

/**
 * Chọn bộ lọc thời gian cho novi/advanced-search-tiktok-api (publishTime):
 * "YESTERDAY" | "WEEK" | "MONTH" | "THREE_MONTH" | "SIX_MONTH" | "ALL_TIME"
 */
function pickNoviPublishTime(youtube: YouTubeMetadata): NoviPublishTime {
  let hours = youtube.hoursSinceUpload;
  if (hours === null && youtube.uploadDate) {
    const ts = Date.parse(`${youtube.uploadDate}T00:00:00Z`);
    if (!Number.isNaN(ts)) {
      hours = Math.max(0, (Date.now() - ts) / (1000 * 3600));
    }
  }
  if (hours === null) return "MONTH"; // mặc định 30 ngày nếu không rõ ngày đăng YouTube
  if (hours <= 24 * 8) return "WEEK"; // 7-8 ngày gần nhất
  if (hours <= 24 * 32) return "MONTH"; // 30 ngày gần nhất
  if (hours <= 24 * 92) return "THREE_MONTH";
  if (hours <= 24 * 185) return "SIX_MONTH";
  return "ALL_TIME";
}

function normalizeDateISO(raw: ApifyTikTokItem): string | undefined {
  const candidates = [raw.createTimeISO, raw.uploadedAtFormatted, raw.uploadedAt];
  for (const val of candidates) {
    if (typeof val === "string" && val.trim()) {
      const parsed = Date.parse(val.trim());
      if (!Number.isNaN(parsed)) {
        return new Date(parsed).toISOString();
      }
    } else if (typeof val === "number" && val > 0) {
      const ms = val > 1e12 ? val : val * 1000;
      return new Date(ms).toISOString();
    }
  }
  const epochVal = raw.create_time ?? raw.createTime;
  if (typeof epochVal === "number" && epochVal > 0) {
    const ms = epochVal > 1e12 ? epochVal : epochVal * 1000;
    return new Date(ms).toISOString();
  }
  return undefined;
}

function extractCoverUrl(raw: ApifyTikTokItem): string | null {
  const v = raw.video;
  if (v) {
    if (typeof v.cover === "string" && v.cover) return v.cover;
    if (v.cover && typeof v.cover === "object" && Array.isArray(v.cover.url_list) && v.cover.url_list[0]) {
      return v.cover.url_list[0];
    }
    if (typeof v.origin_cover === "string" && v.origin_cover) return v.origin_cover;
    if (
      v.origin_cover &&
      typeof v.origin_cover === "object" &&
      Array.isArray(v.origin_cover.url_list) &&
      v.origin_cover.url_list[0]
    ) {
      return v.origin_cover.url_list[0];
    }
    if (typeof v.thumbnail === "string" && v.thumbnail) return v.thumbnail;
  }
  return (
    raw.videoMeta?.coverUrl ||
    raw.videoMeta?.originalCoverUrl ||
    (Array.isArray(raw.covers) ? raw.covers[0] : undefined) ||
    null
  );
}

function extractMatchedQuery(raw: ApifyTikTokItem): string {
  if (typeof raw.searchKeyword === "string" && raw.searchKeyword.trim()) return raw.searchKeyword.trim();
  if (typeof raw.keyword === "string" && raw.keyword.trim()) return raw.keyword.trim();
  if (typeof raw.searchQuery === "string" && raw.searchQuery.trim()) return raw.searchQuery.trim();
  if (typeof raw.__search_terms === "string" && raw.__search_terms.trim()) return raw.__search_terms.trim();
  if (raw.__search_terms && typeof raw.__search_terms === "object") {
    if (typeof raw.__search_terms.keyword === "string" && raw.__search_terms.keyword.trim()) {
      return raw.__search_terms.keyword.trim();
    }
    if (typeof raw.__search_terms.keywords === "string" && raw.__search_terms.keywords.trim()) {
      return raw.__search_terms.keywords.trim();
    }
    if (Array.isArray(raw.__search_terms.keywords) && raw.__search_terms.keywords[0]) {
      return String(raw.__search_terms.keywords[0]).trim();
    }
  }
  return "";
}

function isWithinDays(isoDate: string | undefined, days: number): boolean {
  if (!isoDate) return false;
  const ts = Date.parse(isoDate);
  if (Number.isNaN(ts)) return false;
  return Date.now() - ts <= days * 24 * 60 * 60 * 1000;
}

function pickBestSubtitleUrl(links?: ApifySubtitleLink[]): string | null {
  if (!Array.isArray(links) || links.length === 0) return null;
  const preferred = ["eng", "en", "vie", "vi"];
  for (const prefix of preferred) {
    const found = links.find(
      (l) =>
        (l.language ?? "").toLowerCase().startsWith(prefix) &&
        Boolean(l.downloadLink || l.tiktokLink)
    );
    if (found) return found.downloadLink || found.tiktokLink || null;
  }
  const anyValid = links.find((l) => Boolean(l.downloadLink || l.tiktokLink));
  return anyValid?.downloadLink || anyValid?.tiktokLink || null;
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
  actorId: string,
  apiToken: string,
  payload: Record<string, unknown>
): Promise<ApifyTikTokItem[]> {
  // Không ép cứng memory=1024 vì mỗi Actor có giới hạn RAM riêng (VD: novi max 512MB, clockworks min 1024MB)
  const endpoint = `https://api.apify.com/v2/actors/${actorId}/run-sync-get-dataset-items?timeout=90`;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 95_000);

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
      throw new Error(`Apify (${actorId}) quá thời gian chờ (95s).`);
    }
    throw new Error(
      `Không thể kết nối Apify API (${actorId}): ${err instanceof Error ? err.message : String(err)}`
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
        `Tài khoản Apify hết hạn mức miễn phí hoặc chưa có quyền chạy ${actorId}.`
      );
    }
    throw new Error(`Lỗi Apify API (${actorId} HTTP ${res.status}): ${errText.slice(0, 200)}`);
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

    const authorObj = typeof raw.author === "object" && raw.author !== null ? raw.author : null;
    const handleRaw =
      authorObj?.unique_id ||
      authorObj?.uniqueId ||
      raw.channel?.username ||
      raw.channel?.name ||
      raw.authorMeta?.name ||
      raw.authorMeta?.uniqueId ||
      (typeof raw.author === "string" ? raw.author : "");
    const nickName =
      authorObj?.nickname?.trim() ||
      raw.channel?.nickname?.trim() ||
      raw.authorMeta?.nickName?.trim() ||
      null;

    const videoId = raw.aweme_id || raw.id || "";
    let rawUrl = "";
    if (handleRaw && videoId) {
      rawUrl = `https://www.tiktok.com/@${handleRaw.replace(/^@/, "")}/video/${videoId}`;
    } else {
      rawUrl = raw.postPage || raw.webVideoUrl || raw.share_url || raw.videoUrl || raw.url || "";
    }
    if (!rawUrl) continue;

    const normalized = normalizeTikTokUrl(rawUrl);
    if (!normalized) continue;

    const authorHandle = handleRaw
      ? `@${handleRaw.replace(/^@/, "")}`
      : extractTikTokHandleFromUrl(normalized);

    const matchedQuery = extractMatchedQuery(raw);
    const qKey = matchedQuery.toLowerCase() || "__default__";
    const rank = (rankCounter.get(qKey) ?? 0) + 1;
    rankCounter.set(qKey, rank);

    const playCount =
      typeof raw.statistics?.play_count === "number"
        ? raw.statistics.play_count
        : typeof raw.views === "number"
          ? raw.views
          : typeof raw.playCount === "number"
            ? raw.playCount
            : undefined;
    const diggCount =
      typeof raw.statistics?.digg_count === "number"
        ? raw.statistics.digg_count
        : typeof raw.likes === "number"
          ? raw.likes
          : typeof raw.diggCount === "number"
            ? raw.diggCount
            : undefined;
    const createTimeISO = normalizeDateISO(raw);

    const isAfterYt = isPostedAfterYouTubeUpload(createTimeISO, youtubeUploadDate);
    const caption = String(raw.desc ?? raw.title ?? raw.text ?? "").replace(/\s+/g, " ").trim();
    const layer = queryToLayer.get(matchedQuery.toLowerCase()) ?? 1;
    const coverUrl = extractCoverUrl(raw);
    const subtitleUrl = pickBestSubtitleUrl(raw.videoMeta?.subtitleLinks);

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
        : `[Top TikTok #${rank} cho: "${matchedQuery || defaultQuery}"]`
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
        searchRank: rank,
        coverUrl,
        subtitleUrl,
        source: "apify",
      },
      rank,
    });
  }

  return out;
}

/**
 * Thuật toán Săn Reup Siêu Tiết Kiệm (2 Luồng Tinh Gọn + Fallback Dự Phòng):
 * - Chỉ chạy tối đa 2 luồng `novi/advanced-search-tiktok-api` song song (~$0.012/luồng -> ~$0.024/video,
 *   gói $5 miễn phí quét được ~200 video/tháng thay vì chỉ ~45 video!).
 *   + Luồng 1: Nguyên văn tiêu đề gốc (sortType=0 Relevance + publishTime WEEK/MONTH, limit=30).
 *   + Luồng 2: Biến thể đảo trật tự / đồng nghĩa chống lệch A/B title (hoặc sortType=2 Most Recent nếu không có biến thể).
 * - Chỉ gọi `clockworks/tiktok-scraper` dự phòng khi cả 2 luồng `novi` đều lỗi hoặc trả về 0 clip.
 */
async function runApifySearchWithSingleToken(
  apiToken: string,
  keywords: KeywordLayers,
  youtube: YouTubeMetadata
): Promise<{
  candidates: RawTikTokCandidate[];
  queriesExecuted: number;
}> {
  const exactOriginalTitle = cleanTikTokQuery(youtube.title) || cleanTikTokQuery(keywords.layer1[0] || "");
  const naturalOrderTitle =
    cleanTikTokQuery(keywords.layer1[1] || "") || buildNaturalOrderVariant(exactOriginalTitle);
  const altQuery1 = cleanTikTokQuery(keywords.layer2[0] || "");

  const secondaryQuery =
    naturalOrderTitle && naturalOrderTitle.toLowerCase() !== exactOriginalTitle.toLowerCase()
      ? naturalOrderTitle
      : altQuery1 && altQuery1.toLowerCase() !== exactOriginalTitle.toLowerCase()
        ? altQuery1
        : "";

  const queryToLayer = new Map<string, 1 | 2 | 3 | 4>();
  if (exactOriginalTitle) queryToLayer.set(exactOriginalTitle.toLowerCase(), 1);
  if (secondaryQuery) {
    queryToLayer.set(secondaryQuery.toLowerCase(), secondaryQuery === naturalOrderTitle ? 1 : 2);
  }

  const country = detectProxyCountry(youtube.title);
  const publishTime = pickNoviPublishTime(youtube);
  const runRecentFilter = publishTime !== "ALL_TIME";

  const taskList: {
    name: string;
    label: "REUP_RECENT" | "TOP_ALLTIME";
    query: string;
    layer: 1 | 2 | 3 | 4;
    promise: Promise<ApifyTikTokItem[]>;
  }[] = [
    {
      name: "novi_relevance_exact",
      label: "REUP_RECENT",
      query: exactOriginalTitle,
      layer: 1,
      promise: runApifyActor(NOVI_ACTOR_ID, apiToken, {
        keywords: [exactOriginalTitle],
        limit: 30,
        isUnlimited: false,
        region: country,
        sortType: 0,
        publishTime: runRecentFilter ? publishTime : "ALL_TIME",
        includeSearchTerms: true,
        fetchUserBio: false,
      }),
    },
  ];

  if (secondaryQuery) {
    taskList.push({
      name: "novi_relevance_alt",
      label: "REUP_RECENT",
      query: secondaryQuery,
      layer: secondaryQuery === naturalOrderTitle ? 1 : 2,
      promise: runApifyActor(NOVI_ACTOR_ID, apiToken, {
        keywords: [secondaryQuery],
        limit: 30,
        isUnlimited: false,
        region: country,
        sortType: 0,
        publishTime: runRecentFilter ? publishTime : "ALL_TIME",
        includeSearchTerms: true,
        fetchUserBio: false,
      }),
    });
  } else if (runRecentFilter) {
    taskList.push({
      name: "novi_latest_exact",
      label: "REUP_RECENT",
      query: exactOriginalTitle,
      layer: 1,
      promise: runApifyActor(NOVI_ACTOR_ID, apiToken, {
        keywords: [exactOriginalTitle],
        limit: 30,
        isUnlimited: false,
        region: country,
        sortType: 2,
        publishTime,
        includeSearchTerms: true,
        fetchUserBio: false,
      }),
    });
  }

  const settled = await Promise.allSettled(taskList.map((t) => t.promise));

  const recentParsed: { candidate: RawTikTokCandidate; rank: number }[] = [];
  const topParsed: { candidate: RawTikTokCandidate; rank: number }[] = [];
  let succeededTasks = 0;
  let firstError: unknown = null;
  let queriesExecuted = 0;

  for (let i = 0; i < settled.length; i++) {
    const res = settled[i];
    const meta = taskList[i];
    if (res.status === "fulfilled") {
      succeededTasks++;
      queriesExecuted++;
      const parsed = parseApifyItems(
        res.value,
        queryToLayer,
        meta.query,
        youtube.uploadDate,
        meta.label
      );
      console.log(`[Apify:${meta.name}] raw=${res.value.length}, parsed=${parsed.length}`);
      recentParsed.push(...parsed);
    } else {
      console.error(`[Apify:${meta.name}] FAILED:`, res.reason);
      if (!firstError) {
        firstError = res.reason;
      }
    }
  }

  // Chỉ gọi clockworks dự phòng nếu Novi trả về 0 clip (và không phải lỗi hết hạn mức 401/402/403)
  const errStr = firstError instanceof Error ? firstError.message : String(firstError ?? "");
  const isBillingOrAuthError =
    errStr.includes("hết hạn mức") || errStr.includes("không hợp lệ") || errStr.includes("chưa có quyền");

  if (recentParsed.length === 0 && !isBillingOrAuthError && exactOriginalTitle) {
    try {
      const cwRaw = await runApifyActor(CLOCKWORKS_ACTOR_ID, apiToken, {
        searchQueries: [exactOriginalTitle],
        searchSection: "",
        resultsPerPage: 12,
        proxyCountryCode: country,
        shouldDownloadVideos: false,
        shouldDownloadCovers: false,
        shouldDownloadSlideshowImages: false,
        downloadSubtitlesOptions: "DOWNLOAD_SUBTITLES",
      });
      succeededTasks++;
      queriesExecuted++;
      const cwParsed = parseApifyItems(
        cwRaw,
        queryToLayer,
        exactOriginalTitle,
        youtube.uploadDate,
        "TOP_ALLTIME"
      );
      console.log(`[Apify:clockworks_fallback] raw=${cwRaw.length}, parsed=${cwParsed.length}`);
      topParsed.push(...cwParsed);
    } catch (cwErr) {
      console.error("[Apify:clockworks_fallback] FAILED:", cwErr);
      if (!firstError) firstError = cwErr;
    }
  }

  if (succeededTasks === 0 && firstError) {
    throw firstError;
  }

  // Hợp nhất ứng viên: ƯU TIÊN TUYỆT ĐỐI clip mới đăng sau YouTube / clip trong 30 ngày gần đây!
  const seen = new Set<string>();
  const authorCounts = new Map<string, number>();
  const officialLower = youtube.officialTikTokHandle?.toLowerCase() ?? null;
  const finalCandidates: RawTikTokCandidate[] = [];

  const canAccept = (c: RawTikTokCandidate): boolean => {
    if (seen.has(c.url)) return false;
    const handleKey = c.authorHandle?.toLowerCase();
    if (handleKey && handleKey !== officialLower) {
      const count = authorCounts.get(handleKey) ?? 0;
      if (count >= 2) return false;
    }
    return true;
  };

  const accept = (c: RawTikTokCandidate) => {
    seen.add(c.url);
    const handleKey = c.authorHandle?.toLowerCase();
    if (handleKey) {
      authorCounts.set(handleKey, (authorCounts.get(handleKey) ?? 0) + 1);
    }
    finalCandidates.push(c);
  };

  // Nhóm 1 (tối đa 25 suất đầu): Clip chắc chắn đăng SAU YouTube HOẶC mới đăng trong 30 ngày từ luồng Săn Reup Mới!
  const freshPool = [
    ...recentParsed.filter((x) => x.candidate.isPostedAfterYouTube !== false),
    ...topParsed.filter(
      (x) =>
        x.candidate.isPostedAfterYouTube === true ||
        (x.candidate.isPostedAfterYouTube === undefined && isWithinDays(x.candidate.createTimeISO, 30))
    ),
  ].sort((a, b) => {
    const aAfter = a.candidate.isPostedAfterYouTube === true ? 2 : isWithinDays(a.candidate.createTimeISO, 30) ? 1 : 0;
    const bAfter = b.candidate.isPostedAfterYouTube === true ? 2 : isWithinDays(b.candidate.createTimeISO, 30) ? 1 : 0;
    if (aAfter !== bAfter) return bAfter - aAfter;
    if (a.rank !== b.rank) return a.rank - b.rank;
    return a.candidate.matchedLayer - b.candidate.matchedLayer;
  });

  for (const item of freshPool) {
    if (!canAccept(item.candidate)) continue;
    accept(item.candidate);
    if (finalCandidates.length >= 25) break;
  }

  // Nhóm 2: Bổ sung thêm các clip từ Luồng Top lên đủ tối đa 35 clip
  const topSorted = topParsed.sort((a, b) => {
    const aAfter = a.candidate.isPostedAfterYouTube === true ? 1 : 0;
    const bAfter = b.candidate.isPostedAfterYouTube === true ? 1 : 0;
    if (aAfter !== bAfter) return bAfter - aAfter;
    if (a.rank !== b.rank) return a.rank - b.rank;
    return a.candidate.matchedLayer - b.candidate.matchedLayer;
  });

  for (const item of topSorted) {
    if (!canAccept(item.candidate)) continue;
    accept(item.candidate);
    if (finalCandidates.length >= 35) break;
  }

  return {
    candidates: finalCandidates,
    queriesExecuted,
  };
}

/**
 * Tự động xoay vòng qua danh sách tối đa 8 tài khoản Apify:
 * - Bỏ qua ngay các tài khoản đã báo hết hạn mức ($5/tháng) trong phiên hiện tại.
 * - Khi key đang dùng báo 401/402/403 (hết credit) -> đánh dấu cạn và tự động chuyển ngay sang key tiếp theo!
 */
export async function searchTikTokWithApify(
  apiTokensOrSingle: string | string[],
  keywords: KeywordLayers,
  youtube: YouTubeMetadata
): Promise<{
  candidates: RawTikTokCandidate[];
  queriesExecuted: number;
  usedKeySlot: number;
  totalKeys: number;
}> {
  const rawList = Array.isArray(apiTokensOrSingle) ? apiTokensOrSingle : [apiTokensOrSingle];
  const tokens: { slot: number; token: string }[] = [];
  const seen = new Set<string>();
  rawList.forEach((raw, idx) => {
    const t = raw.trim();
    if (!t || seen.has(t)) return;
    seen.add(t);
    tokens.push({ slot: idx + 1, token: t });
  });

  if (tokens.length === 0) {
    throw new Error("Chưa cấu hình APIFY_API_TOKEN. Hãy mở Cài đặt để dán ít nhất 1 token Apify.");
  }

  // Ưu tiên các key chưa bị đánh dấu cạn trước; nếu tất cả đều bị đánh dấu cạn thì vẫn thử lại 1 vòng đề phòng vừa reset tháng mới
  const healthy = tokens.filter((t) => !isTokenMarkedExhausted(t.token));
  const ordered = healthy.length > 0 ? healthy : tokens;

  let lastError: unknown = null;
  for (const entry of ordered) {
    try {
      const res = await runApifySearchWithSingleToken(entry.token, keywords, youtube);
      exhaustedApifyTokens.delete(entry.token);
      return {
        ...res,
        usedKeySlot: entry.slot,
        totalKeys: tokens.length,
      };
    } catch (err) {
      lastError = err;
      if (isApifyQuotaOrAuthError(err)) {
        exhaustedApifyTokens.set(entry.token, Date.now());
        console.warn(
          `[Apify] Key #${entry.slot}/${tokens.length} hết hạn mức hoặc không hợp lệ -> chuyển sang key tiếp theo...`
        );
        continue;
      }
      // Nếu lỗi tạm thời mà vẫn còn key khác -> thử tiếp key sau
      if (ordered.length > 1) {
        console.warn(`[Apify] Key #${entry.slot}/${tokens.length} lỗi tạm thời -> thử key tiếp theo...`);
        continue;
      }
      throw err;
    }
  }

  const lastMsg = lastError instanceof Error ? lastError.message : String(lastError ?? "");
  throw new Error(
    `Tất cả ${tokens.length}/${tokens.length} tài khoản Apify đã hết hạn mức miễn phí hoặc lỗi (${lastMsg.slice(0, 140)}).`
  );
}
