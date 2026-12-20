import type { KeywordLayers, RawTikTokCandidate, YouTubeMetadata } from "./types";

interface SerperOrganicItem {
  title?: string;
  link?: string;
  snippet?: string;
  position?: number;
}

interface SerperResponse {
  organic?: SerperOrganicItem[];
  message?: string;
}

export interface SerperQueryPlan {
  layer: 1 | 2 | 3 | 4;
  query: string;
}

function sanitizeQueryTerm(term: string): string {
  return term
    .replace(/["'“”‘’?!.,;:()[\]{}\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function extractTikTokHandleFromUrl(url: string): string | null {
  const m = url.match(/tiktok\.com\/@([A-Za-z0-9_.]+)/i);
  return m?.[1] ? `@${m[1]}` : null;
}

export function normalizeTikTokUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    if (!host.includes("tiktok.com")) return null;
    // Bỏ các trang hệ thống không phải clip/kênh cụ thể
    const pathname = parsed.pathname.replace(/\/+$/, "");
    if (!pathname || pathname === "/discover" || pathname === "/explore" || pathname === "/tag") {
      return null;
    }
    return `https://www.tiktok.com${pathname}`;
  } catch {
    return null;
  }
}

export function buildSerperQueries(
  keywords: KeywordLayers,
  youtube: YouTubeMetadata
): SerperQueryPlan[] {
  const plans: SerperQueryPlan[] = [];
  const seenQueries = new Set<string>();

  const pushPlan = (layer: 1 | 2 | 3 | 4, rawQuery: string) => {
    const q = rawQuery.replace(/\s+/g, " ").trim();
    const key = q.toLowerCase();
    if (!q || seenQueries.has(key)) return;
    seenQueries.add(key);
    plans.push({ layer, query: q });
  };

  // Lớp 1a: Tiêu đề lõi không bọc ngoặc kép cứng (bắt được cả trường hợp đảo trật tự từ)
  const l1Primary = keywords.layer1[0]
    ? sanitizeQueryTerm(keywords.layer1[0])
    : sanitizeQueryTerm(youtube.title);
  if (l1Primary) {
    pushPlan(1, `site:tiktok.com ${l1Primary}`);
  }

  // Lớp 1b: Handle TikTok chính chủ HOẶC tên kênh + 5 từ lõi tiêu đề
  if (youtube.officialTikTokHandle) {
    const cleanHandle = youtube.officialTikTokHandle.replace(/^@/, "");
    const shortTitle = sanitizeQueryTerm(youtube.title).split(" ").slice(0, 6).join(" ");
    pushPlan(1, `site:tiktok.com/@${cleanHandle} ${shortTitle}`);
  } else {
    const cleanChannel = sanitizeQueryTerm(youtube.channel);
    const shortTitle = l1Primary.split(" ").slice(0, 5).join(" ");
    if (cleanChannel && shortTitle) {
      pushPlan(1, `site:tiktok.com ${cleanChannel} ${shortTitle}`);
    }
  }

  // Lớp 2: Biến tấu đồng nghĩa / giật tít (không bọc ngoặc kép cứng nguyên câu dài để tránh 0 kết quả)
  const l2Terms = keywords.layer2.map(sanitizeQueryTerm).filter(Boolean);
  if (l2Terms[0]) {
    pushPlan(2, `site:tiktok.com ${l2Terms[0]}`);
  }

  // Lớp 3: Tên nhân vật + hành động cốt lõi (không ép part 1) & biến thể part 1 / pt 1 / part 2
  const l3Terms = keywords.layer3.map(sanitizeQueryTerm).filter(Boolean);
  if (l3Terms[0]) {
    const baseWithoutPart = l3Terms[0]
      .replace(/\b(part|pt|phần|phan)\s*[12]\b/gi, "")
      .replace(/\s+/g, " ")
      .trim();
    const core = baseWithoutPart || l3Terms[0];
    pushPlan(3, `site:tiktok.com ${core}`);
    pushPlan(3, `site:tiktok.com ${core} ("part 1" OR "pt 1" OR "part 2")`);
  }

  // Lớp 4: Câu Hook mở đầu (rút gọn 8 từ không ngoặc kép cứng để tăng độ phủ)
  const l4Hook = keywords.layer4[0]
    ? sanitizeQueryTerm(keywords.layer4[0]).split(" ").slice(0, 8).join(" ")
    : "";
  if (l4Hook && l4Hook.length >= 8) {
    pushPlan(4, `site:tiktok.com ${l4Hook}`);
  }

  return plans;
}

function isVietnameseTitle(text: string): boolean {
  return /[ăâđêôơưàáạảãầấậẩẫằắặẳẵèéẹẻẽềếệểễìíịỉĩòóọỏõồốộổỗờớợởỡùúụủũừứựửữỳýỵỷỹ]/i.test(text);
}

async function resolveGoogleGotoUrl(rawUrl: string): Promise<string> {
  if (!rawUrl.includes("google.com/goto")) return rawUrl;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3_500);
  try {
    const res = await fetch(rawUrl, {
      method: "GET",
      redirect: "manual",
      headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" },
      signal: controller.signal,
    });
    const loc = res.headers.get("location");
    if (loc && loc.startsWith("http")) return loc;
    return rawUrl;
  } catch {
    return rawUrl;
  } finally {
    clearTimeout(timer);
  }
}

async function runSingleSerperQuery(
  apiKey: string,
  query: string,
  locale: { gl: string; hl: string }
): Promise<SerperOrganicItem[]> {
  const res = await fetch("https://google.serper.dev/search", {
    method: "POST",
    headers: {
      "X-API-KEY": apiKey,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      q: query,
      num: 10,
      gl: locale.gl,
      hl: locale.hl,
    }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    if (res.status === 401 || res.status === 403) {
      throw new Error("Serper API Key không hợp lệ hoặc đã hết hạn.");
    }
    if (res.status === 400 && errText.toLowerCase().includes("credit")) {
      throw new Error("Serper API đã hết hạn mức query miễn phí.");
    }
    throw new Error(`Lỗi Serper API (HTTP ${res.status}): ${errText.slice(0, 200)}`);
  }

  const data = (await res.json()) as SerperResponse;
  return Array.isArray(data.organic) ? data.organic : [];
}

function hasStrongEarlySignal(
  candidates: RawTikTokCandidate[],
  youtube: YouTubeMetadata
): boolean {
  const officialClean = youtube.officialTikTokHandle?.toLowerCase() ?? null;
  const titleWords = youtube.title
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 4);

  for (const c of candidates) {
    if (!c.url.includes("/video/")) continue;
    if (officialClean && c.authorHandle?.toLowerCase() === officialClean) {
      return true;
    }
    if (titleWords.length >= 3) {
      const hay = `${c.title} ${c.snippet}`.toLowerCase();
      const matched = titleWords.filter((w) => hay.includes(w)).length;
      if (matched / titleWords.length >= 0.7) {
        return true;
      }
    }
  }
  return false;
}

export async function searchTikTokWithSerper(
  apiKey: string,
  keywords: KeywordLayers,
  youtube: YouTubeMetadata,
  options: { earlyExit: boolean }
): Promise<{
  candidates: RawTikTokCandidate[];
  queriesExecuted: number;
  earlyExited: boolean;
}> {
  const queryPlans = buildSerperQueries(keywords, youtube);
  const byUrl = new Map<string, RawTikTokCandidate>();
  const isVi = isVietnameseTitle(youtube.title) || Boolean(youtube.transcriptLanguage?.toLowerCase().startsWith("vi"));
  const locale = isVi ? { gl: "vn", hl: "vi" } : { gl: "us", hl: "en" };
  let queriesExecuted = 0;
  let earlyExited = false;

  for (let i = 0; i < queryPlans.length; i++) {
    const plan = queryPlans[i];
    const items = await runSingleSerperQuery(apiKey, plan.query, locale);
    queriesExecuted++;

    // Giải mã song song các link google.com/goto?url=... (chiếm tới 90% kết quả Serper gần đây!) thành link tiktok.com thật!
    const resolvedItems = await Promise.all(
      items.map(async (item) => {
        if (!item.link) return null;
        const finalLink = item.link.includes("google.com/goto")
          ? await resolveGoogleGotoUrl(item.link)
          : item.link;
        return { ...item, link: finalLink };
      })
    );

    for (const item of resolvedItems) {
      if (!item?.link) continue;
      const normalized = normalizeTikTokUrl(item.link);
      if (!normalized) continue;
      const itemTitle = (item.title ?? "").trim() || normalized;
      const itemSnippet = (item.snippet ?? "").trim();
      // Nếu YouTube gốc tiếng Anh -> bỏ qua kết quả tiếng Việt / vietsub
      if (!isVi && isVietnameseTitle(`${itemTitle} ${itemSnippet}`)) continue;
      if (!byUrl.has(normalized)) {
        byUrl.set(normalized, {
          url: normalized,
          title: itemTitle,
          snippet: itemSnippet,
          authorHandle: extractTikTokHandleFromUrl(normalized),
          matchedLayer: plan.layer,
          queryUsed: plan.query,
          source: "serper",
        });
      }
    }

    // Nếu bật Early-Exit và Lớp 1 đã cho tín hiệu trùng mạnh -> dừng sớm để tiết kiệm credit
    const isLastLayer1 =
      plan.layer === 1 && (i + 1 >= queryPlans.length || queryPlans[i + 1].layer > 1);
    if (options.earlyExit && isLastLayer1 && i + 1 < queryPlans.length) {
      if (hasStrongEarlySignal(Array.from(byUrl.values()), youtube)) {
        earlyExited = true;
        break;
      }
    }
  }

  // Ưu tiên link /video/ trước link profile chung, giới hạn tối đa 15 ứng viên gửi AI đối chiếu
  const sorted = Array.from(byUrl.values()).sort((a, b) => {
    const aIsVideo = a.url.includes("/video/") ? 1 : 0;
    const bIsVideo = b.url.includes("/video/") ? 1 : 0;
    if (aIsVideo !== bIsVideo) return bIsVideo - aIsVideo;
    return a.matchedLayer - b.matchedLayer;
  });

  return {
    candidates: sorted.slice(0, 15),
    queriesExecuted,
    earlyExited,
  };
}
