import { extractTikTokHandleFromUrl, normalizeTikTokUrl } from "./serper";
import type { KeywordLayers, RawTikTokCandidate, YouTubeMetadata } from "./types";

const APIFY_ACTOR_ID = "clockworks~tiktok-scraper";

interface ApifySubtitleLink {
  language?: string;
  downloadLink?: string;
  tiktokLink?: string;
}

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
  covers?: string[];
  videoMeta?: {
    coverUrl?: string;
    originalCoverUrl?: string;
    subtitleLinks?: ApifySubtitleLink[];
  };
  authorMeta?: {
    name?: string;
    nickName?: string;
    uniqueId?: string;
  };
  author?: string;
  error?: string;
  errorDescription?: string;
}

type ApifyVideoSearchDateFilter =
  | "ALL_TIME"
  | "PAST_24_HOURS"
  | "PAST_WEEK"
  | "PAST_MONTH"
  | "LAST_3_MONTHS"
  | "LAST_6_MONTHS";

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
 * Chọn bộ lọc thời gian đúng schema của Apify clockworks/tiktok-scraper (videoSearchDateFilter):
 * "PAST_24_HOURS" | "PAST_WEEK" | "PAST_MONTH" | "LAST_3_MONTHS" | "LAST_6_MONTHS" | "ALL_TIME"
 */
function pickDynamicDateFilter(youtube: YouTubeMetadata): ApifyVideoSearchDateFilter {
  let hours = youtube.hoursSinceUpload;
  if (hours === null && youtube.uploadDate) {
    const ts = Date.parse(`${youtube.uploadDate}T00:00:00Z`);
    if (!Number.isNaN(ts)) {
      hours = Math.max(0, (Date.now() - ts) / (1000 * 3600));
    }
  }
  if (hours === null) return "PAST_MONTH"; // mặc định 30 ngày nếu không rõ ngày đăng
  if (hours <= 24 * 8) return "PAST_WEEK"; // 7-8 ngày gần nhất (dung sai múi giờ)
  if (hours <= 24 * 32) return "PAST_MONTH"; // 30 ngày gần nhất
  if (hours <= 24 * 92) return "LAST_3_MONTHS"; // 3 tháng gần nhất
  if (hours <= 24 * 185) return "LAST_6_MONTHS"; // 6 tháng gần nhất
  return "ALL_TIME"; // video cũ > 6 tháng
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
    const coverUrl =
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

  // Tập trung 4 mũi tìm kiếm sát nhất với cách dân reup đặt chữ trên video (OCR) và caption:
  // 1. Nguyên văn tiêu đề gốc ("why was vegeta forgiven but sasuke wasn't")
  // 2. Biến thể đảo trật tự tự nhiên (keywords.layer1[1] hoặc tự sinh: "why vegeta was forgiven but sasuke wasn't")
  // 3. Biến thể đồng nghĩa / A/B test title (keywords.layer2[0]: "why fans forgave vegeta but hated sasuke")
  // 4. Cụm thực thể lõi ngắn gọn (keywords.layer3[0]: "vegeta forgiven sasuke")
  const exactOriginalTitle = cleanTikTokQuery(youtube.title) || cleanTikTokQuery(keywords.layer1[0] || "");
  const naturalOrderTitle =
    cleanTikTokQuery(keywords.layer1[1] || "") || buildNaturalOrderVariant(exactOriginalTitle);
  const altQuery1 = cleanTikTokQuery(keywords.layer2[0] || "");
  const partQuery = cleanTikTokQuery(keywords.layer3[0] || "");
  const altQuery2 = cleanTikTokQuery(keywords.layer2[1] || "");

  const pushUnique = (list: ApifyQueryEntry[], layer: 1 | 2 | 3 | 4, q: string) => {
    const cleaned = q.trim();
    if (!cleaned) return;
    if (list.some((e) => e.query.toLowerCase() === cleaned.toLowerCase())) return;
    list.push({ layer, query: cleaned });
  };

  // Luồng A (LATEST Reup Hunter): sắp xếp MỚI NHẤT (LATEST) trong cửa sổ ngày đăng -> tóm sạch clip 5-20 tim vừa reup!
  const trackAQueries: ApifyQueryEntry[] = [];
  pushUnique(trackAQueries, 1, exactOriginalTitle);
  pushUnique(trackAQueries, 1, naturalOrderTitle);
  pushUnique(trackAQueries, 2, altQuery1);
  pushUnique(trackAQueries, 3, partQuery);

  // Luồng B (Top Tab All-time, không dùng add-on trả phí): chạy đủ 4 query trên tab Top mặc định của TikTok
  const trackBQueries: ApifyQueryEntry[] = [];
  pushUnique(trackBQueries, 1, exactOriginalTitle);
  pushUnique(trackBQueries, 1, naturalOrderTitle);
  pushUnique(trackBQueries, 2, altQuery1);
  if (partQuery) {
    pushUnique(trackBQueries, 3, partQuery);
  } else if (altQuery2) {
    pushUnique(trackBQueries, 2, altQuery2);
  }

  const queryToLayer = new Map<string, 1 | 2 | 3 | 4>();
  for (const e of [...trackAQueries, ...trackBQueries]) {
    queryToLayer.set(e.query.toLowerCase(), e.layer);
  }

  const dynamicDateFilter = pickDynamicDateFilter(youtube);
  const runRecentTrack = dynamicDateFilter !== "ALL_TIME" && trackAQueries.length > 0;

  const baseOpts = {
    shouldDownloadVideos: false,
    shouldDownloadCovers: false,
    shouldDownloadSlideshowImages: false,
    downloadSubtitlesOptions: "DOWNLOAD_SUBTITLES",
    proxyConfiguration: {
      useApifyProxy: true,
    },
  };

  // Chạy song song cả 2 luồng:
  // - Luồng A: /video + LATEST + videoSearchDateFilter -> đưa clip reup 10-17 tim mới đăng lên đầu bảng!
  // - Luồng B: Top tab mặc định ("") -> bắt các clip lên Top tìm kiếm (như Will Haunts / FonggVincenzo) kể cả khi bộ lọc ngày bị giới hạn!
  const tasks: Promise<ApifyTikTokItem[]>[] = [];
  if (runRecentTrack) {
    tasks.push(
      runApifyActor(apiToken, {
        ...baseOpts,
        searchQueries: trackAQueries.map((q) => q.query),
        searchSection: "/video",
        videoSearchSorting: "LATEST",
        videoSearchDateFilter: dynamicDateFilter,
        resultsPerPage: 15,
      })
    );
  }

  tasks.push(
    runApifyActor(apiToken, {
      ...baseOpts,
      searchQueries: trackBQueries.map((q) => q.query),
      searchSection: "",
      resultsPerPage: 15,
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

  // Tách riêng suất để clip ĐĂNG SAU YOUTUBE (từ CẢ Luồng A LATEST lẫn Luồng B Top) luôn lên đầu!
  // Giới hạn tối đa 2 clip / 1 tác giả (trừ chính chủ) để tránh 1 kênh spam chiếm hết suất.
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

  // Nhóm 1 (tối đa 24 suất đầu): TẤT CẢ clip chắc chắn đăng SAU YouTube (từ cả Luồng A LATEST lẫn Luồng B Top),
  // cộng thêm kết quả từ Luồng A nếu không rõ ngày đăng YouTube — xếp theo rank TRƯỚC để Top #1-#6 của cả 4 query đều lọt vào!
  const postYouTubePool = [
    ...recentParsed.filter((x) => x.candidate.isPostedAfterYouTube !== false),
    ...topParsed.filter((x) => x.candidate.isPostedAfterYouTube === true),
  ].sort((a, b) => {
    const aStrictAfter = a.candidate.isPostedAfterYouTube === true ? 1 : 0;
    const bStrictAfter = b.candidate.isPostedAfterYouTube === true ? 1 : 0;
    if (aStrictAfter !== bStrictAfter) return bStrictAfter - aStrictAfter;
    if (a.rank !== b.rank) return a.rank - b.rank;
    return a.candidate.matchedLayer - b.candidate.matchedLayer;
  });

  for (const item of postYouTubePool) {
    if (!canAccept(item.candidate)) continue;
    accept(item.candidate);
    if (finalCandidates.length >= 24) break;
  }

  // Nhóm 2: Bổ sung thêm các clip từ Luồng B (Top Search toàn thời gian) lên đủ tối đa 35 clip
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

  const queriesExecuted =
    (runRecentTrack ? trackAQueries.length : 0) + trackBQueries.length;

  return {
    candidates: finalCandidates,
    queriesExecuted,
  };
}
