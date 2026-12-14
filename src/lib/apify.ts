import { extractTikTokHandleFromUrl, normalizeTikTokUrl } from "./serper";
import type { KeywordLayers, RawTikTokCandidate, YouTubeMetadata } from "./types";

const CLOCKWORKS_ACTOR_ID = "clockworks~tiktok-scraper";
const APIDOJO_ACTOR_ID = "apidojo~tiktok-scraper";

interface ApifySubtitleLink {
  language?: string;
  downloadLink?: string;
  tiktokLink?: string;
}

interface ApifyTikTokItem {
  id?: string;
  text?: string;
  desc?: string;
  title?: string;
  postPage?: string;
  webVideoUrl?: string;
  videoUrl?: string;
  url?: string;
  playCount?: number;
  views?: number;
  diggCount?: number;
  likes?: number;
  createTimeISO?: string;
  createTime?: number;
  uploadedAt?: string | number;
  uploadedAtFormatted?: string;
  searchQuery?: string;
  searchKeyword?: string;
  keyword?: string;
  covers?: string[];
  video?: {
    cover?: string;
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
        uniqueId?: string;
        nickname?: string;
        name?: string;
      };
  error?: string;
  errorDescription?: string;
}

type ApiDojoDateRange =
  | "ALL_TIME"
  | "YESTERDAY"
  | "THIS_WEEK"
  | "THIS_MONTH"
  | "LAST_THREE_MONTHS"
  | "LAST_SIX_MONTHS";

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
 * Chọn bộ lọc thời gian cho apidojo/tiktok-scraper (dateRange, miễn phí không tính add-on):
 * "YESTERDAY" | "THIS_WEEK" | "THIS_MONTH" | "LAST_THREE_MONTHS" | "LAST_SIX_MONTHS" | "ALL_TIME"
 */
function pickApiDojoDateRange(youtube: YouTubeMetadata): ApiDojoDateRange {
  let hours = youtube.hoursSinceUpload;
  if (hours === null && youtube.uploadDate) {
    const ts = Date.parse(`${youtube.uploadDate}T00:00:00Z`);
    if (!Number.isNaN(ts)) {
      hours = Math.max(0, (Date.now() - ts) / (1000 * 3600));
    }
  }
  if (hours === null) return "THIS_MONTH"; // mặc định 30 ngày nếu không rõ ngày đăng YouTube
  if (hours <= 24 * 8) return "THIS_WEEK"; // 7-8 ngày gần nhất
  if (hours <= 24 * 32) return "THIS_MONTH"; // 30 ngày gần nhất
  if (hours <= 24 * 92) return "LAST_THREE_MONTHS";
  if (hours <= 24 * 185) return "LAST_SIX_MONTHS";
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
  if (typeof raw.createTime === "number" && raw.createTime > 0) {
    const ms = raw.createTime > 1e12 ? raw.createTime : raw.createTime * 1000;
    return new Date(ms).toISOString();
  }
  return undefined;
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
  const endpoint = `https://api.apify.com/v2/actors/${actorId}/run-sync-get-dataset-items?timeout=90&memory=1024`;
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
      raw.channel?.username ||
      raw.channel?.name ||
      authorObj?.uniqueId ||
      raw.authorMeta?.name ||
      raw.authorMeta?.uniqueId ||
      (typeof raw.author === "string" ? raw.author : "");
    const nickName =
      raw.channel?.nickname?.trim() ||
      authorObj?.nickname?.trim() ||
      raw.authorMeta?.nickName?.trim() ||
      null;

    let rawUrl = raw.postPage || raw.webVideoUrl || raw.videoUrl || raw.url || "";
    if (!rawUrl && handleRaw && raw.id) {
      rawUrl = `https://www.tiktok.com/@${handleRaw.replace(/^@/, "")}/video/${raw.id}`;
    }
    if (!rawUrl) continue;

    const normalized = normalizeTikTokUrl(rawUrl);
    if (!normalized) continue;

    const authorHandle = handleRaw
      ? `@${handleRaw.replace(/^@/, "")}`
      : extractTikTokHandleFromUrl(normalized);

    const matchedQuery = String(raw.searchKeyword ?? raw.keyword ?? raw.searchQuery ?? "").trim();
    const qKey = matchedQuery.toLowerCase() || "__default__";
    const rank = (rankCounter.get(qKey) ?? 0) + 1;
    rankCounter.set(qKey, rank);

    const playCount =
      typeof raw.views === "number"
        ? raw.views
        : typeof raw.playCount === "number"
          ? raw.playCount
          : undefined;
    const diggCount =
      typeof raw.likes === "number"
        ? raw.likes
        : typeof raw.diggCount === "number"
          ? raw.diggCount
          : undefined;
    const createTimeISO = normalizeDateISO(raw);

    const isAfterYt = isPostedAfterYouTubeUpload(createTimeISO, youtubeUploadDate);
    const caption = String(raw.title ?? raw.text ?? raw.desc ?? "").replace(/\s+/g, " ").trim();
    const layer = queryToLayer.get(matchedQuery.toLowerCase()) ?? 1;
    const coverUrl =
      raw.video?.cover ||
      raw.video?.thumbnail ||
      raw.videoMeta?.coverUrl ||
      raw.videoMeta?.originalCoverUrl ||
      (Array.isArray(raw.covers) ? raw.covers[0] : undefined) ||
      null;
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
 * Thuật toán Săn Reup Đa Động Cơ (Multi-Engine Dual-Track):
 * - Luồng 1 (apidojo/tiktok-scraper — RELEVANCE + dateRange THIS_WEEK/THIS_MONTH):
 *   Không bị lỗi Device ID 2483 của clockworks & không tính phí add-on lọc ngày -> tóm cực chuẩn clip reup mới 5-20 tim!
 * - Luồng 2 (apidojo/tiktok-scraper — DATE_POSTED mới nhất):
 *   Xếp thẳng clip mới đăng lên #1 kể cả mới được 0-10 tim!
 * - Luồng 3 (clockworks/tiktok-scraper — Top tab sạch, chỉ chạy 2 query tiêu đề sắc bén + proxyCountryCode):
 *   Giữ làm lưới dự phòng & bổ sung subtitleLinks.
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

  const exactOriginalTitle = cleanTikTokQuery(youtube.title) || cleanTikTokQuery(keywords.layer1[0] || "");
  const naturalOrderTitle =
    cleanTikTokQuery(keywords.layer1[1] || "") || buildNaturalOrderVariant(exactOriginalTitle);
  const altQuery1 = cleanTikTokQuery(keywords.layer2[0] || "");
  const noApostropheTitle = exactOriginalTitle.replace(/'/g, "");

  const pushUnique = (list: ApifyQueryEntry[], layer: 1 | 2 | 3 | 4, q: string) => {
    const cleaned = q.trim();
    if (!cleaned) return;
    if (list.some((e) => e.query.toLowerCase() === cleaned.toLowerCase())) return;
    list.push({ layer, query: cleaned });
  };

  // Chỉ dùng các cụm tiêu đề SẮC BÉN (tránh nhét cụm 3 từ chung chung gây nhiễu clip viral 2024!)
  const recentQueries: ApifyQueryEntry[] = [];
  pushUnique(recentQueries, 1, exactOriginalTitle);
  pushUnique(recentQueries, 1, naturalOrderTitle);
  pushUnique(recentQueries, 2, altQuery1);
  if (noApostropheTitle.toLowerCase() !== exactOriginalTitle.toLowerCase() && recentQueries.length < 4) {
    pushUnique(recentQueries, 1, noApostropheTitle);
  }

  const latestQueries: ApifyQueryEntry[] = [];
  pushUnique(latestQueries, 1, exactOriginalTitle);
  pushUnique(latestQueries, 1, naturalOrderTitle);

  const topClockworksQueries: ApifyQueryEntry[] = [];
  pushUnique(topClockworksQueries, 1, exactOriginalTitle);
  pushUnique(topClockworksQueries, 2, altQuery1 || naturalOrderTitle);

  const queryToLayer = new Map<string, 1 | 2 | 3 | 4>();
  for (const e of [...recentQueries, ...latestQueries, ...topClockworksQueries]) {
    queryToLayer.set(e.query.toLowerCase(), e.layer);
  }

  const country = detectProxyCountry(youtube.title);
  const dateRange = pickApiDojoDateRange(youtube);
  const runRecentFilter = dateRange !== "ALL_TIME";

  // Chạy song song 3 luồng độc lập:
  // 1) apidojo RELEVANCE trong cửa sổ ngày (THIS_WEEK / THIS_MONTH) -> tóm cả FonggVincenzo (10 tim) & Will Haunts (17 tim)!
  // 2) apidojo DATE_POSTED mới nhất -> tóm clip vừa đăng 0-10 tim!
  // 3) clockworks Top tab sạch (chỉ 2 query sắc bén, không filter trả phí gây lỗi 2483)
  const taskList: {
    label: "REUP_RECENT" | "TOP_ALLTIME";
    queryCount: number;
    promise: Promise<ApifyTikTokItem[]>;
  }[] = [
    {
      label: "REUP_RECENT",
      queryCount: recentQueries.length,
      promise: runApifyActor(APIDOJO_ACTOR_ID, apiToken, {
        keywords: recentQueries.map((q) => q.query),
        sortType: "RELEVANCE",
        dateRange: runRecentFilter ? dateRange : "ALL_TIME",
        location: country,
        includeSearchKeywords: true,
        maxItems: 40,
      }),
    },
  ];

  if (runRecentFilter && latestQueries.length > 0) {
    taskList.push({
      label: "REUP_RECENT",
      queryCount: latestQueries.length,
      promise: runApifyActor(APIDOJO_ACTOR_ID, apiToken, {
        keywords: latestQueries.map((q) => q.query),
        sortType: "DATE_POSTED",
        dateRange,
        location: country,
        includeSearchKeywords: true,
        maxItems: 24,
      }),
    });
  }

  if (topClockworksQueries.length > 0) {
    taskList.push({
      label: "TOP_ALLTIME",
      queryCount: topClockworksQueries.length,
      promise: runApifyActor(CLOCKWORKS_ACTOR_ID, apiToken, {
        searchQueries: topClockworksQueries.map((q) => q.query),
        searchSection: "",
        resultsPerPage: 12,
        proxyCountryCode: country,
        shouldDownloadVideos: false,
        shouldDownloadCovers: false,
        shouldDownloadSlideshowImages: false,
        downloadSubtitlesOptions: "DOWNLOAD_SUBTITLES",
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
      queriesExecuted += meta.queryCount;
      const parsed = parseApifyItems(
        res.value,
        queryToLayer,
        exactOriginalTitle,
        youtube.uploadDate,
        meta.label
      );
      if (meta.label === "REUP_RECENT") {
        recentParsed.push(...parsed);
      } else {
        topParsed.push(...parsed);
      }
    } else if (!firstError) {
      firstError = res.reason;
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
