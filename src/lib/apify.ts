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
  videoCover?: string;
  cover?: string | { url_list?: string[] };
  coverUrl?: string;
  originCover?: string;
  thumbnail?: string;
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
    originCover?: string | { url_list?: string[] };
    dynamic_cover?: string | { url_list?: string[] };
    dynamicCover?: string | { url_list?: string[] };
    ai_dynamic_cover?: string | { url_list?: string[] };
    reflow_cover?: string | { url_list?: string[] };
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
  | "THREE_MONTHS"
  | "SIX_MONTHS";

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
  if (hours === null) return "THREE_MONTHS"; // mặc định 3 tháng nếu không rõ ngày đăng YouTube (tránh lọt reup >30 ngày)
  if (hours <= 24) return "YESTERDAY"; // Chế độ săn kèo nóng <= 24 giờ (bắt clip vừa đăng 15 phút - 2 giờ, 0-5 tim!)
  if (hours <= 24 * 8) return "WEEK"; // 7-8 ngày gần nhất
  if (hours <= 24 * 32) return "MONTH"; // 30 ngày gần nhất
  if (hours <= 24 * 92) return "THREE_MONTHS";
  if (hours <= 24 * 185) return "SIX_MONTHS";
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

function pickCoverCandidate(val: unknown): string | null {
  if (typeof val === "string" && val.startsWith("http")) return val;
  if (val && typeof val === "object" && "url_list" in val) {
    const list = (val as { url_list?: unknown[] }).url_list;
    if (Array.isArray(list)) {
      const first = list.find((u) => typeof u === "string" && u.startsWith("http"));
      if (typeof first === "string") return first;
    }
  }
  return null;
}

function extractCoverUrl(raw: ApifyTikTokItem): string | null {
  const v = raw.video;
  const candidates: unknown[] = [
    raw.videoCover,
    raw.coverUrl,
    raw.cover,
    raw.originCover,
    raw.thumbnail,
    v?.cover,
    v?.origin_cover,
    v?.originCover,
    v?.dynamic_cover,
    v?.dynamicCover,
    v?.ai_dynamic_cover,
    v?.reflow_cover,
    v?.thumbnail,
    raw.videoMeta?.coverUrl,
    raw.videoMeta?.originalCoverUrl,
    Array.isArray(raw.covers) ? raw.covers[0] : undefined,
  ];
  for (const cand of candidates) {
    const hit = pickCoverCandidate(cand);
    if (hit) return hit;
  }
  return null;
}

function hasVietnameseOrNonLatinText(text: string): boolean {
  if (!text) return false;
  if (/[ăâđêôơưàáạảãầấậẩẫằắặẳẵèéẹẻẽềếệểễìíịỉĩòóọỏõồốộổỗờớợởỡùúụủũừứựửữỳýỵỷỹ]/i.test(text)) {
    return true;
  }
  if (/\b(vietsub|sub\s*vi[eệ]t|thuy[eế]t\s*minh|l[oồ]ng\s*ti[eế]ng|review\s*phim|t[oó]m\s*t[aắ]t\s*phim|ph[aầ]n\s*\d|t[aậ]p\s*\d)\b/i.test(text)) {
    return true;
  }
  // Lọc script không phải Latin (Ả Rập, Nga, Thái, Trung, Nhật, Hàn)
  if (/[\u0400-\u04FF\u0600-\u06FF\u0E00-\u0E7F\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]/.test(text)) {
    return true;
  }
  return false;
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

export interface ApifyPrefetchResult {
  query: string;
  items: ApifyTikTokItem[];
  usedToken: string;
  usedSlot: number;
  totalKeys: number;
  error?: unknown;
}

function normalizeTokenPool(apiTokensOrSingle: string | string[]): { slot: number; token: string }[] {
  const rawList = Array.isArray(apiTokensOrSingle) ? apiTokensOrSingle : [apiTokensOrSingle];
  const tokens: { slot: number; token: string }[] = [];
  const seen = new Set<string>();
  rawList.forEach((raw, idx) => {
    const t = raw.trim();
    if (!t || seen.has(t)) return;
    seen.add(t);
    tokens.push({ slot: idx + 1, token: t });
  });
  return tokens;
}

/**
 * Bắn trước Luồng 1 Apify (nguyên văn tiêu đề gốc) SONG SONG với Bước 2 Gemini phân tích từ khóa
 * để rút ngắn 3-5 giây chờ nối đuôi!
 */
export async function startApifyExactTitlePrefetch(
  apiTokensOrSingle: string | string[],
  youtube: YouTubeMetadata
): Promise<ApifyPrefetchResult | null> {
  const tokens = normalizeTokenPool(apiTokensOrSingle);
  const exactOriginalTitle = cleanTikTokQuery(youtube.title);
  if (tokens.length === 0 || !exactOriginalTitle) return null;

  const country = detectProxyCountry(youtube.title);
  const publishTime = pickNoviPublishTime(youtube);
  const runRecentFilter = publishTime !== "ALL_TIME";

  const healthy = tokens.filter((t) => !isTokenMarkedExhausted(t.token));
  const ordered = healthy.length > 0 ? healthy : tokens;

  let lastError: unknown = null;
  for (const entry of ordered) {
    try {
      const items = await runApifyActor(NOVI_ACTOR_ID, entry.token, {
        keywords: [exactOriginalTitle],
        limit: 30,
        isUnlimited: false,
        region: country,
        sortType: 0,
        publishTime: runRecentFilter ? publishTime : "ALL_TIME",
        includeSearchTerms: true,
        fetchUserBio: false,
      });
      exhaustedApifyTokens.delete(entry.token);
      return {
        query: exactOriginalTitle,
        items,
        usedToken: entry.token,
        usedSlot: entry.slot,
        totalKeys: tokens.length,
      };
    } catch (err) {
      lastError = err;
      if (isApifyQuotaOrAuthError(err)) {
        exhaustedApifyTokens.set(entry.token, Date.now());
        console.warn(
          `[Apify:prefetch] Key #${entry.slot}/${tokens.length} hết hạn mức hoặc không hợp lệ -> chuyển sang key tiếp theo...`
        );
        continue;
      }
      if (ordered.length > 1) {
        continue;
      }
      break;
    }
  }

  return {
    query: exactOriginalTitle,
    items: [],
    usedToken: "",
    usedSlot: 0,
    totalKeys: tokens.length,
    error: lastError,
  };
}

/**
 * Tự động xoay vòng qua danh sách tối đa 8 tài khoản Apify:
 * - Chạy Luồng 2 SONG SONG NGAY LẬP TỨC với `prefetchedTrack1Promise` (không chờ Luồng 1 xong mới chạy Luồng 2!)
 * - Khi key đang dùng báo 401/402/403 (hết credit) -> đánh dấu cạn và tự động chuyển ngay sang key tiếp theo!
 */
export async function searchTikTokWithApify(
  apiTokensOrSingle: string | string[],
  keywords: KeywordLayers,
  youtube: YouTubeMetadata,
  prefetchedTrack1Promise?: Promise<ApifyPrefetchResult | null> | null
): Promise<{
  candidates: RawTikTokCandidate[];
  queriesExecuted: number;
  usedKeySlot: number;
  totalKeys: number;
}> {
  const tokens = normalizeTokenPool(apiTokensOrSingle);
  if (tokens.length === 0) {
    throw new Error("Chưa cấu hình APIFY_API_TOKEN. Hãy mở Cài đặt để dán ít nhất 1 token Apify.");
  }

  const exactOriginalTitle = cleanTikTokQuery(youtube.title) || cleanTikTokQuery(keywords.layer1[0] || "");
  const naturalOrderTitle =
    cleanTikTokQuery(keywords.layer1[1] || "") || buildNaturalOrderVariant(exactOriginalTitle);
  const charFromL3 = cleanTikTokQuery(keywords.layer3[0] || "");
  const charFallback =
    Array.isArray(keywords.characters) && keywords.characters.length > 0
      ? cleanTikTokQuery(
          `${keywords.characters.slice(0, 2).join(" ")} ${exactOriginalTitle.split(" ").slice(0, 3).join(" ")}`
        )
      : "";
  const layer3CharQuery =
    charFromL3 && charFromL3.toLowerCase() !== exactOriginalTitle.toLowerCase()
      ? charFromL3
      : charFallback && charFallback.toLowerCase() !== exactOriginalTitle.toLowerCase()
        ? charFallback
        : "";

  const layer2Candidates = [
    cleanTikTokQuery(keywords.layer2[0] || ""),
    cleanTikTokQuery(keywords.layer3[1] || ""),
    naturalOrderTitle,
    cleanTikTokQuery(keywords.layer4[0] || ""),
    exactOriginalTitle ? `${exactOriginalTitle.split(" ").slice(0, 6).join(" ")} part 1` : "",
  ].filter(Boolean);

  const usedQueryKeys = new Set<string>();
  if (exactOriginalTitle) usedQueryKeys.add(exactOriginalTitle.toLowerCase());
  if (layer3CharQuery) usedQueryKeys.add(layer3CharQuery.toLowerCase());

  const track4Query =
    layer2Candidates.find((q) => !usedQueryKeys.has(q.toLowerCase())) || "";
  const track4Layer: 1 | 2 | 3 | 4 =
    track4Query && track4Query === cleanTikTokQuery(keywords.layer2[0] || "")
      ? 2
      : track4Query && track4Query === cleanTikTokQuery(keywords.layer4[0] || "")
        ? 4
        : track4Query && track4Query === naturalOrderTitle
          ? 1
          : 3;

  const country = detectProxyCountry(youtube.title);
  const publishTime = pickNoviPublishTime(youtube);
  const runRecentFilter = publishTime !== "ALL_TIME";
  const effectivePubTime: NoviPublishTime = runRecentFilter ? publishTime : "ALL_TIME";

  // Helper chạy 1 query Novi có tự động xoay vòng qua 8 key
  const runSingleNoviWithRotation = async (
    query: string,
    sortType: 0 | 2,
    pubTime: NoviPublishTime
  ): Promise<ApifyPrefetchResult> => {
    const healthy = tokens.filter((t) => !isTokenMarkedExhausted(t.token));
    const ordered = healthy.length > 0 ? healthy : tokens;
    let lastErr: unknown = null;
    for (const entry of ordered) {
      try {
        const items = await runApifyActor(NOVI_ACTOR_ID, entry.token, {
          keywords: [query],
          limit: 25,
          isUnlimited: false,
          region: country,
          sortType,
          publishTime: pubTime,
          includeSearchTerms: true,
          fetchUserBio: false,
        });
        exhaustedApifyTokens.delete(entry.token);
        return {
          query,
          items,
          usedToken: entry.token,
          usedSlot: entry.slot,
          totalKeys: tokens.length,
        };
      } catch (err) {
        lastErr = err;
        if (isApifyQuotaOrAuthError(err)) {
          exhaustedApifyTokens.set(entry.token, Date.now());
          console.warn(
            `[Apify] Key #${entry.slot}/${tokens.length} hết hạn mức hoặc không hợp lệ -> chuyển sang key tiếp theo...`
          );
          continue;
        }
        if (ordered.length > 1) continue;
        break;
      }
    }
    return {
      query,
      items: [],
      usedToken: "",
      usedSlot: 0,
      totalKeys: tokens.length,
      error: lastErr,
    };
  };

  // CHẠY SONG SONG 4 LUỒNG PHỦ ĐỦ 4 LỚP + MOST RECENT (cùng thời gian chờ ~4-6s như 2 luồng!):
  // - Luồng 1 (Lớp 1 Relevance, tái sử dụng prefetch): Tiêu đề gốc -> bắt OCR/Audio index của TikTok
  // - Luồng 2 (Lớp 1 Most Recent sortType=2): Tiêu đề gốc xếp theo MỚI NHẤT -> kéo clip reup ít tim (10-100 tim) lên Top đầu!
  // - Luồng 3 (Lớp 3 Tên nhân vật / Show trong video): bắt clip reup giấu tiêu đề gốc, chỉ ghi tên nhân vật/show ở caption!
  // - Luồng 4 (Lớp 2 Giật tít / Part 1 / Hook Lớp 4): bắt clip đổi tiêu đề lách hoặc ghi Part 1!
  const track1Promise: Promise<ApifyPrefetchResult | null> =
    prefetchedTrack1Promise ??
    (exactOriginalTitle
      ? runSingleNoviWithRotation(exactOriginalTitle, 0, effectivePubTime)
      : Promise.resolve(null));

  const track2Promise: Promise<ApifyPrefetchResult | null> = exactOriginalTitle
    ? runSingleNoviWithRotation(exactOriginalTitle, 2, effectivePubTime)
    : Promise.resolve(null);

  const track3Promise: Promise<ApifyPrefetchResult | null> = layer3CharQuery
    ? runSingleNoviWithRotation(layer3CharQuery, 0, effectivePubTime)
    : Promise.resolve(null);

  const track4Promise: Promise<ApifyPrefetchResult | null> = track4Query
    ? runSingleNoviWithRotation(track4Query, 0, "ALL_TIME")
    : Promise.resolve(null);

  const trackResults = await Promise.all([
    track1Promise,
    track2Promise,
    track3Promise,
    track4Promise,
  ]);

  const queryToLayer = new Map<string, 1 | 2 | 3 | 4>();
  if (exactOriginalTitle) queryToLayer.set(exactOriginalTitle.toLowerCase(), 1);
  if (layer3CharQuery) queryToLayer.set(layer3CharQuery.toLowerCase(), 3);
  if (track4Query) queryToLayer.set(track4Query.toLowerCase(), track4Layer);

  const perTrackBuckets: { candidate: RawTikTokCandidate; rank: number }[][] = [];
  const allParsed: { candidate: RawTikTokCandidate; rank: number }[] = [];
  let succeededTasks = 0;
  let queriesExecuted = 0;
  let usedKeySlot = 1;
  let firstError: unknown = null;
  let activeToken = "";

  const effectiveTrackLabel: "REUP_RECENT" | "TOP_ALLTIME" = runRecentFilter
    ? "REUP_RECENT"
    : "TOP_ALLTIME";

  for (let ti = 0; ti < trackResults.length; ti++) {
    const res = trackResults[ti];
    if (!res) continue;
    if (!res.error) {
      succeededTasks++;
      queriesExecuted++;
      if (res.usedSlot > 0) usedKeySlot = res.usedSlot;
      if (res.usedToken) activeToken = res.usedToken;
      const parsed = parseApifyItems(
        res.items,
        queryToLayer,
        res.query,
        youtube.uploadDate,
        ti === 1 ? "REUP_RECENT" : effectiveTrackLabel
      );
      const coversCount = parsed.filter((p) => Boolean(p.candidate.coverUrl)).length;
      console.log(
        `[Apify:novi_T${ti + 1}(${res.query.slice(0, 32)})] raw=${res.items.length}, parsed=${parsed.length}, covers=${coversCount}`
      );
      perTrackBuckets.push(parsed);
      allParsed.push(...parsed);
    } else if (!firstError) {
      firstError = res.error;
    }
  }

  // Chỉ gọi clockworks dự phòng nếu cả 4 luồng Novi trả về 0 clip (và không phải do hết hạn mức tất cả key)
  if (allParsed.length === 0 && exactOriginalTitle && !(succeededTasks === 0 && isApifyQuotaOrAuthError(firstError))) {
    const fallbackToken = activeToken || tokens.find((t) => !isTokenMarkedExhausted(t.token))?.token || tokens[0].token;
    try {
      const cwRaw = await runApifyActor(CLOCKWORKS_ACTOR_ID, fallbackToken, {
        searchQueries: [exactOriginalTitle],
        searchSection: "",
        resultsPerPage: 15,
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
      perTrackBuckets.push(cwParsed);
      allParsed.push(...cwParsed);
    } catch (cwErr) {
      console.error("[Apify:clockworks_fallback] FAILED:", cwErr);
      if (!firstError) firstError = cwErr;
    }
  }

  if (succeededTasks === 0 && firstError) {
    const lastMsg = firstError instanceof Error ? firstError.message : String(firstError ?? "");
    throw new Error(
      `Tất cả ${tokens.length}/${tokens.length} tài khoản Apify đã hết hạn mức miễn phí hoặc lỗi (${lastMsg.slice(0, 140)}).`
    );
  }

  // Hợp nhất công bằng (Round-Robin giữa cả 4 luồng!) tối đa 30 ứng viên để clip reup ít tim từ Luồng 2 (Most Recent) & Luồng 3 (Nhân vật) KHÔNG BAO GIỜ bị đè bởi clip viral cũ!
  const seen = new Set<string>();
  const authorCounts = new Map<string, number>();
  const officialLower = youtube.officialTikTokHandle?.toLowerCase() ?? null;
  const isYoutubeVietnamese = country === "VN" || Boolean(youtube.transcriptLanguage?.toLowerCase().startsWith("vi"));
  const finalCandidates: RawTikTokCandidate[] = [];

  const canAccept = (c: RawTikTokCandidate): boolean => {
    if (seen.has(c.url)) return false;
    // Nếu video YouTube gốc là tiếng Anh (không phải tiếng Việt) -> lọc thẳng các clip caption tiếng Việt / vietsub / chữ Ả Rập-Trung-Nga để không chiếm slot ứng viên!
    const handleKey = c.authorHandle?.toLowerCase();
    if (!isYoutubeVietnamese && (!officialLower || handleKey !== officialLower)) {
      if (hasVietnameseOrNonLatinText(c.title)) return false;
    }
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

  // Vòng A: Round-robin ưu tiên clip ĐĂNG SAU YouTube (hoặc chưa rõ ngày đăng) từ đều cả 4 luồng
  const freshBuckets = perTrackBuckets.map((bucket) =>
    bucket.filter((x) => x.candidate.isPostedAfterYouTube !== false)
  );
  const maxFreshLen = freshBuckets.reduce((mx, b) => Math.max(mx, b.length), 0);
  for (let idx = 0; idx < maxFreshLen && finalCandidates.length < 24; idx++) {
    for (const bucket of freshBuckets) {
      const item = bucket[idx];
      if (!item) continue;
      if (!canAccept(item.candidate)) continue;
      accept(item.candidate);
      if (finalCandidates.length >= 24) break;
    }
  }

  // Vòng B: Bổ sung thêm tối đa lên 30 ứng viên từ phần còn lại
  const remainingPool = [...allParsed].sort((a, b) => {
    const aAfter = a.candidate.isPostedAfterYouTube === true ? 2 : a.candidate.isPostedAfterYouTube === undefined ? 1 : 0;
    const bAfter = b.candidate.isPostedAfterYouTube === true ? 2 : b.candidate.isPostedAfterYouTube === undefined ? 1 : 0;
    if (aAfter !== bAfter) return bAfter - aAfter;
    if (a.rank !== b.rank) return a.rank - b.rank;
    return a.candidate.matchedLayer - b.candidate.matchedLayer;
  });

  for (const item of remainingPool) {
    if (!canAccept(item.candidate)) continue;
    accept(item.candidate);
    if (finalCandidates.length >= 30) break;
  }

  return {
    candidates: finalCandidates,
    queriesExecuted,
    usedKeySlot,
    totalKeys: tokens.length,
  };
}
