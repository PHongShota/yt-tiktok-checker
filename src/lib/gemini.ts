import fs from "node:fs";
import { GoogleGenAI, Type } from "@google/genai";
import { extractTikTokHandleFromUrl, normalizeTikTokUrl } from "./serper";
import { cleanupTikTokTempDir, extractTikTokContent } from "./tiktok";
import type {
  DeepVerifyResult,
  DeepVerifyVerdict,
  GeminiAnalysisResult,
  KeywordLayers,
  MatchConfidence,
  OverallStatus,
  RawTikTokCandidate,
  TrafficLightLevel,
  TrafficLightResult,
  VerifiedTikTokMatch,
  YouTubeMetadata,
} from "./types";

const PRIMARY_MODEL = (process.env.GEMINI_MODEL || "gemini-3.5-flash-lite").trim();
const MODEL_CANDIDATES = Array.from(
  new Set([
    PRIMARY_MODEL,
    "gemini-3.5-flash-lite",
    "gemini-3.5-flash",
    "gemini-3.0-flash",
    "gemini-2.5-flash",
    "gemini-2.5-flash-lite",
  ])
);

async function withRetry<T>(fn: () => Promise<T>, maxRetries = 2): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      const msg = err instanceof Error ? err.message : String(err);
      const isRetryable =
        msg.includes("429") ||
        msg.includes("503") ||
        msg.includes("RESOURCE_EXHAUSTED") ||
        msg.includes("UNAVAILABLE") ||
        msg.toLowerCase().includes("high demand") ||
        msg.toLowerCase().includes("overloaded");
      if (!isRetryable || attempt === maxRetries) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 1200 * (attempt + 1)));
    }
  }
  throw lastError;
}

async function callWithModelFallback<T>(
  runner: (model: string) => Promise<T>
): Promise<T> {
  let lastError: unknown;
  for (const model of MODEL_CANDIDATES) {
    try {
      return await withRetry(() => runner(model));
    } catch (err) {
      lastError = err;
      const msg = err instanceof Error ? err.message : String(err);
      const lower = msg.toLowerCase();
      const shouldFallback =
        msg.includes("404") ||
        msg.includes("NOT_FOUND") ||
        lower.includes("no longer available") ||
        msg.includes("503") ||
        msg.includes("UNAVAILABLE") ||
        msg.includes("429") ||
        msg.includes("RESOURCE_EXHAUSTED") ||
        lower.includes("high demand") ||
        lower.includes("overloaded");
      if (!shouldFallback) {
        throw err;
      }
    }
  }
  throw lastError;
}

function createClient(apiKey: string): GoogleGenAI {
  if (!apiKey.trim()) {
    throw new Error("Chưa cấu hình GEMINI_API_KEY. Hãy mở phần Cài đặt (Settings) để nhập key.");
  }
  return new GoogleGenAI({ apiKey: apiKey.trim() });
}

function buildTrafficLightLabel(level: TrafficLightLevel): string {
  if (level === "RED") return "ĐÈN ĐỎ — Rủi ro kiểm duyệt cao";
  if (level === "YELLOW") return "ĐÈN VÀNG — Cần lưu ý nhẹ / Video mới";
  return "ĐÈN XANH — An toàn kiểm duyệt";
}

function cleanKeywordList(arr: unknown, maxItems: number): string[] {
  if (!Array.isArray(arr)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of arr) {
    const s = String(item ?? "").replace(/\s+/g, " ").trim();
    if (!s || s.length < 2) continue;
    const key = s.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
    if (out.length >= maxItems) break;
  }
  return out;
}

function buildRepresentativeTranscript(youtube: YouTubeMetadata): string {
  const full = (youtube.fullTranscript || "").trim();
  if (!full) return youtube.summaryExcerpt || "";
  if (full.length <= 4200) return full;
  // Lấy mẫu đầu + giữa + cuối video để không bỏ sót tên nhân vật/show xuất hiện ở giữa hoặc cuối video!
  const start = full.slice(0, 1800);
  const midStart = Math.max(1800, Math.floor(full.length / 2) - 650);
  const middle = full.slice(midStart, midStart + 1300);
  const end = full.slice(Math.max(midStart + 1300, full.length - 1100));
  return `${start}\n[...đoạn giữa video...]\n${middle}\n[...đoạn cuối video...]\n${end}`;
}

export async function analyzeYouTubeVideo(
  apiKey: string,
  youtube: YouTubeMetadata
): Promise<GeminiAnalysisResult> {
  const ai = createClient(apiKey);
  const sampledTranscript = buildRepresentativeTranscript(youtube);

  const prompt = `Bạn là chuyên gia nghiên cứu nội dung YouTube & TikTok (reup/cắt Part) và chính sách kiểm duyệt TikTok.
Hãy phân tích video YouTube sau và trả về JSON đúng schema:

[THÔNG TIN VIDEO YOUTUBE]
- Tiêu đề gốc: ${youtube.title}
- Kênh: ${youtube.channel}
- Ngày đăng: ${youtube.uploadDate ?? "Không rõ"} ${youtube.isNewerThan48h ? "(VIDEO MỚI DƯỚI 48 GIỜ)" : ""}
- Lượt xem: ${youtube.viewCount}
- TikTok chính chủ trong mô tả: ${youtube.officialTikTokHandle ?? youtube.officialTikTokUrl ?? "Không tìm thấy"}
- Tags: ${youtube.tags.slice(0, 15).join(", ") || "Không có"}
- Chapters: ${youtube.chapters.slice(0, 15).join(" | ") || "Không có"}
- Mô tả (trích): ${youtube.description.slice(0, 1200) || "Không có"}
- Hook 15 giây đầu: ${youtube.hook15s || "(Không có transcript)"}
- Transcript đại diện toàn video (đầu + giữa + cuối):
"""
${sampledTranscript || "(Không có transcript - phân tích từ tiêu đề & mô tả)"}
"""

[YÊU CẦU CHI TIẾT]
1. summaryVi: Tóm tắt nội dung video bằng tiếng Việt (2-3 câu ngắn gọn, đi thẳng vào trọng tâm).
2. characters (1-6 tên): Liệt kê chính xác tên các NHÂN VẬT / NGƯỜI THẬT / CHỦ THỂ CỐT LÕI xuất hiện trong video (trích từ tiêu đề, mô tả, chapters, tags và transcript; VD: ["Frieza", "Gohan", "Nappa", "King Vegeta", "Vegeta"] hoặc ["Plastic Face Dating Show", "Yunnan"]). GIỮ NGUYÊN NGÔN NGỮ GỐC, không bịa tên không có trong dữ liệu video!
3. Bộ từ khóa 4 lớp để tìm xem video đã bị reup/cắt Part trên TikTok hay chưa.
   QUY TẮC NGÔN NGỮ BẮT BUỘC: TẤT CẢ từ khóa ở cả 4 lớp PHẢI DÙNG ĐÚNG NGÔN NGỮ GỐC của video YouTube (nếu video tiếng Anh thì 100% từ khóa cả 4 lớp phải là tiếng Anh, TUYỆT ĐỐI KHÔNG dịch sang tiếng Việt; chỉ dùng tiếng Việt nếu video gốc là tiếng Việt).
   - layer1 (2-3 từ khóa):
     + Từ khóa 1: Tiêu đề gốc đã lược bỏ dấu câu thừa (?, !, :, ngoặc).
     + Từ khóa 2: Biến thể đảo trật tự từ tự nhiên của tiêu đề (VD: "why was X..." -> "why X was...") hoặc tên kênh + 3-4 từ lõi.
     + Nếu có handle TikTok chính chủ thì thêm 1 từ khóa kèm @handle.
   - layer2 (3 từ khóa): 3 cụm từ khóa ngắn gọn (4-7 từ) đồng nghĩa / giật tít mà dân reup TikTok hay in lên banner đầu video, BẮT BUỘC lồng tên nhân vật/chủ thể chính trong video (CÙNG NGÔN NGỮ video gốc). Ví dụ: "Frieza vs 20 Saiyans" -> ["Gohan convinced Frieza to turn good", "Nappa asked Frieza life insurance", "Frieza roasted King Vegeta"].
   - layer3 (3-4 từ khóa): Từ khóa tập trung vào TÊN NHÂN VẬT TRONG VIDEO + hành động/sự kiện đặc trưng (3-6 từ) để tóm các clip reup cắt từng đoạn/nhân vật và clip gắn Part 1/Part 2:
     + Từ khóa 1-2: Tên 1-2 nhân vật cụ thể trong video + hành động/sự việc cốt lõi (KHÔNG ép cứng chữ "part 1", VD: "Gohan Frieza Dragon Ball wish", "Nappa Frieza life insurance").
     + Từ khóa 3-4: Tên nhân vật/chủ thể lõi kết hợp "part 1" / "part 2" (VD: "Frieza Saiyans part 1", "plastic face dating show part 1").
   - layer4 (1-2 từ khóa): Cụm Hook mở đầu đắt giá (5-9 từ ngắn gọn) trích từ 15 giây đầu (ưu tiên cụm có tên nhân vật/chi tiết độc nhất). Nếu không có transcript thì tạo cụm 5-8 từ đặc trưng từ tiêu đề + nhân vật.
4. trafficLight (Chấm nhãn Đèn Giao Thông rủi ro kiểm duyệt TikTok):
   - RED (ĐÈN ĐỎ): Dính án mạng/giết người, xả súng, tự tử/tự hại, chính trị gây tranh cãi, cận cảnh y tế kinh dị (kim tiêm, vết loét, máu me, phẫu thuật), 18+/khiêu dâm, đánh nhau/bạo lực nặng.
   - YELLOW (ĐÈN VÀNG): Có từ lóng/chửi thề nhẹ cần bíp, chủ đề hơi nhạy cảm, hoặc video quá mới (dưới 48h) Google có thể chưa index kịp.
   - GREEN (ĐÈN XANH): Công nghệ/AI/Crypto sạch, hài đời thường, anime, game, kiến thức, drama giải trí sạch kiểm duyệt.
   - reasons: 1-3 lý do ngắn gọn bằng tiếng Việt.`;

  const response = await callWithModelFallback((model) =>
    ai.models.generateContent({
      model,
      contents: prompt,
      config: {
        temperature: 0.15,
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            summaryVi: { type: Type.STRING },
            characters: { type: Type.ARRAY, items: { type: Type.STRING } },
            keywords: {
              type: Type.OBJECT,
              properties: {
                layer1: { type: Type.ARRAY, items: { type: Type.STRING } },
                layer2: { type: Type.ARRAY, items: { type: Type.STRING } },
                layer3: { type: Type.ARRAY, items: { type: Type.STRING } },
                layer4: { type: Type.ARRAY, items: { type: Type.STRING } },
              },
              required: ["layer1", "layer2", "layer3", "layer4"],
            },
            trafficLight: {
              type: Type.OBJECT,
              properties: {
                level: { type: Type.STRING, enum: ["RED", "YELLOW", "GREEN"] },
                reasons: { type: Type.ARRAY, items: { type: Type.STRING } },
              },
              required: ["level", "reasons"],
            },
          },
          required: ["summaryVi", "characters", "keywords", "trafficLight"],
        },
      },
    })
  );

  const rawText = response.text?.trim() ?? "";
  if (!rawText) {
    throw new Error("Gemini không trả về dữ liệu phân tích.");
  }

  const parsed = JSON.parse(rawText) as {
    summaryVi: string;
    characters?: string[];
    keywords: KeywordLayers;
    trafficLight: { level: TrafficLightLevel; reasons: string[] };
  };

  // Đảm bảo fallback an toàn nếu lớp nào đó bị trống
  const characters = cleanKeywordList(parsed.characters, 6);
  const layer1 = cleanKeywordList(parsed.keywords?.layer1, 3);
  if (layer1.length === 0) {
    layer1.push(`${youtube.title} ${youtube.channel}`.trim());
  }
  if (youtube.officialTikTokHandle && !layer1.some((k) => k.toLowerCase().includes(youtube.officialTikTokHandle!.toLowerCase()))) {
    layer1.push(`${youtube.officialTikTokHandle} ${youtube.title.split(" ").slice(0, 6).join(" ")}`);
  }

  const layer2 = cleanKeywordList(parsed.keywords?.layer2, 3);
  const layer3 = cleanKeywordList(parsed.keywords?.layer3, 4);
  const layer4 = cleanKeywordList(parsed.keywords?.layer4, 2);

  // Kết hợp quy tắc chắc chắn bằng code cho video mới < 48h & cảnh báo Đèn Đỏ
  let level: TrafficLightLevel = parsed.trafficLight?.level ?? "GREEN";
  const reasons = cleanKeywordList(parsed.trafficLight?.reasons, 4);

  if (youtube.isNewerThan48h) {
    const ageNote = "Video mới đăng dưới 48 giờ — Google có thể chưa index kịp clip reup trên TikTok.";
    if (!reasons.some((r) => r.includes("48"))) {
      reasons.push(ageNote);
    }
    if (level === "GREEN") {
      level = "YELLOW";
    }
  }

  let warningNote: string | null = null;
  if (level === "RED") {
    warningNote =
      "CẢNH BÁO ĐÈN ĐỎ: Chủ đề dễ bị TikTok bóp reach hoặc xóa video. Nếu kết quả tìm kiếm bị trắng, nhiều khả năng là do bị kiểm duyệt chứ KHÔNG phải kèo ngon chưa ai làm!";
  } else if (level === "YELLOW" && youtube.isNewerThan48h) {
    warningNote =
      "Video đăng chưa đầy 48 giờ: Google có thể chưa index các clip reup mới lên TikTok. Hãy bấm nút 'Check nóng trên TikTok' ở các từ khóa bên dưới để kiểm tra trực tiếp.";
  }

  const trafficLight: TrafficLightResult = {
    level,
    label: buildTrafficLightLabel(level),
    reasons: reasons.length > 0 ? reasons : ["Chủ đề giải trí / thông tin sạch kiểm duyệt."],
    warningNote,
  };

  return {
    summaryVi: parsed.summaryVi?.trim() || "Không có tóm tắt.",
    keywords: { characters, layer1, layer2, layer3, layer4 },
    trafficLight,
  };
}

export async function searchTikTokWithGeminiGrounding(
  apiKey: string,
  keywords: KeywordLayers,
  youtube: YouTubeMetadata
): Promise<{
  candidates: RawTikTokCandidate[];
  queriesExecuted: number;
}> {
  const ai = createClient(apiKey);

  const allKeywords = [
    ...keywords.layer1.map((k) => `[Lớp 1] ${k}`),
    ...keywords.layer2.map((k) => `[Lớp 2] ${k}`),
    ...keywords.layer3.map((k) => `[Lớp 3] ${k}`),
    ...keywords.layer4.map((k) => `[Lớp 4] ${k}`),
  ];

  const prompt = `Hãy dùng công cụ Google Search để tìm kiếm trên site:tiktok.com xem video YouTube sau đã có clip reup/cắt part hoặc clip chính chủ trên TikTok chưa.

Video YouTube gốc:
- Tiêu đề: ${youtube.title}
- Kênh: ${youtube.channel}
- TikTok chính chủ (nếu có): ${youtube.officialTikTokHandle ?? "Không có"}

Các cụm từ khóa 4 lớp cần tìm với site:tiktok.com:
${allKeywords.join("\n")}

Hãy liệt kê tất cả các URL tiktok.com liên quan bạn tìm được kèm tiêu đề ngắn và tài khoản @handle.`;

  const response = await callWithModelFallback((model) =>
    ai.models.generateContent({
      model,
      contents: prompt,
      config: {
        temperature: 0.1,
        tools: [{ googleSearch: {} }],
      },
    })
  );

  const byUrl = new Map<string, RawTikTokCandidate>();

  // CHỈ nhận URL có thật từ groundingMetadata.groundingChunks (TUYỆT ĐỐI KHÔNG quét URL tự viết trong response.text để chống AI bịa link ảo!)
  const candidateObj = response.candidates?.[0];
  const groundingMetadata = candidateObj?.groundingMetadata;
  const chunks = groundingMetadata?.groundingChunks ?? [];
  const webSearchQueries = groundingMetadata?.webSearchQueries ?? [];

  for (const chunk of chunks) {
    const uri = chunk.web?.uri;
    const title = chunk.web?.title ?? "";
    if (!uri) continue;
    const normalized = normalizeTikTokUrl(uri);
    if (!normalized) continue;
    if (!byUrl.has(normalized)) {
      byUrl.set(normalized, {
        url: normalized,
        title: title || normalized,
        snippet: `Tìm thấy qua Google Search Grounding (${title})`,
        authorHandle: extractTikTokHandleFromUrl(normalized),
        matchedLayer: 1,
        queryUsed: webSearchQueries[0] ?? "Gemini Google Search Grounding",
        source: "gemini_grounding",
      });
    }
  }

  return {
    candidates: Array.from(byUrl.values()).slice(0, 15),
    queriesExecuted: Math.max(1, webSearchQueries.length),
  };
}

function isHashtagOnlyOrMinimalCaption(caption: string): boolean {
  const withoutTags = caption
    .replace(/#[\p{L}\p{N}_]+/gu, " ")
    .replace(/@[A-Za-z0-9_.]+/g, " ")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  const words = withoutTags ? withoutTags.split(" ").filter(Boolean) : [];
  return withoutTags.length < 16 || words.length < 3;
}

function isOlderThanDays(isoDate: string | undefined, days: number): boolean {
  if (!isoDate) return false;
  const ts = Date.parse(isoDate);
  if (Number.isNaN(ts)) return false;
  return Date.now() - ts > days * 24 * 60 * 60 * 1000;
}

function isYouTubeVietnameseVideo(youtube: YouTubeMetadata): boolean {
  if (youtube.transcriptLanguage?.toLowerCase().startsWith("vi")) return true;
  return /[ăâđêôơưàáạảãầấậẩẫằắặẳẵèéẹẻẽềếệểễìíịỉĩòóọỏõồốộổỗờớợởỡùúụủũừứựửữỳýỵỷỹ]/i.test(
    youtube.title
  );
}

function hasVietnameseOrForeignSubText(text: string | null | undefined): boolean {
  if (!text) return false;
  if (/[ăâđêôơưàáạảãầấậẩẫằắặẳẵèéẹẻẽềếệểễìíịỉĩòóọỏõồốộổỗờớợởỡùúụủũừứựửữỳýỵỷỹ]/i.test(text)) {
    return true;
  }
  if (/\b(vietsub|sub\s*vi[eệ]t|thuy[eế]t\s*minh|l[oồ]ng\s*ti[eế]ng|review\s*phim|t[oó]m\s*t[aắ]t\s*phim)\b/i.test(text)) {
    return true;
  }
  if (/[\u0400-\u04FF\u0600-\u06FF\u0E00-\u0E7F\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]/.test(text)) {
    return true;
  }
  return false;
}

interface BatchCoverOcrEntry {
  index: number;
  ocrText: string;
  reupTemplateMatched: boolean;
  isTalkingHead: boolean;
  isForeignLanguage: boolean;
  titleOrTopicMatchScore: number;
  visualReason: string;
}

/**
 * Quét OCR ảnh bìa HÀNG LOẠT bằng Gemini Vision (tối đa 16-18 clip trong 2-3 batch song song ~2 giây!)
 * Giải quyết triệt để lỗ hổng dân reup giấu tiêu đề gốc vào chữ in trên khung hình (VD: "ADULT CARTOONS THAT SHOULD NOT EXIST | Part 1/5")
 * trong khi caption TikTok lại viết hoàn toàn khác!
 */
async function batchOcrCandidateCovers(
  ai: GoogleGenAI,
  youtube: YouTubeMetadata,
  summaryVi: string,
  candidates: RawTikTokCandidate[],
  keywords?: KeywordLayers
): Promise<Map<number, BatchCoverOcrEntry>> {
  const resultMap = new Map<number, BatchCoverOcrEntry>();
  const characters = keywords?.characters ?? [];

  // Ưu tiên lấy tối đa 18 ứng viên /video/ đăng sau YouTube có coverUrl để quét OCR trực tiếp ảnh bìa!
  const targetIndices: number[] = [];
  for (let i = 0; i < candidates.length && targetIndices.length < 18; i++) {
    const c = candidates[i];
    if (!c.url.includes("/video/") || !c.coverUrl) continue;
    if (c.isPostedAfterYouTube === false) continue;
    targetIndices.push(i);
  }
  if (targetIndices.length === 0) return resultMap;

  // Tải song song toàn bộ ảnh bìa nhỏ (~20-40KB mỗi ảnh, tổng ~0.8s)
  const fetched = await Promise.all(
    targetIndices.map(async (idx) => {
      const img = await fetchCoverImageInlineData(candidates[idx].coverUrl);
      return img ? { idx, img } : null;
    })
  );
  const validItems = fetched.filter((x): x is { idx: number; img: { mimeType: string; data: string } } => x !== null);
  if (validItems.length === 0) return resultMap;

  // Chia thành các batch 6-8 ảnh chạy song song để Gemini Vision đọc chữ cực nét & chính xác từng ảnh
  const BATCH_SIZE = 6;
  const chunks: { idx: number; img: { mimeType: string; data: string } }[][] = [];
  for (let i = 0; i < validItems.length; i += BATCH_SIZE) {
    chunks.push(validItems.slice(i, i + BATCH_SIZE));
  }

  const responseSchema = {
    type: Type.OBJECT,
    properties: {
      items: {
        type: Type.ARRAY,
        items: {
          type: Type.OBJECT,
          properties: {
            index: { type: Type.INTEGER },
            ocrText: { type: Type.STRING },
            reupTemplateMatched: { type: Type.BOOLEAN },
            isTalkingHead: { type: Type.BOOLEAN },
            isForeignLanguage: { type: Type.BOOLEAN },
            titleOrTopicMatchScore: { type: Type.INTEGER },
            visualReason: { type: Type.STRING },
          },
          required: [
            "index",
            "ocrText",
            "reupTemplateMatched",
            "isTalkingHead",
            "isForeignLanguage",
            "titleOrTopicMatchScore",
            "visualReason",
          ],
        },
      },
    },
    required: ["items"],
  };

  await Promise.all(
    chunks.map(async (chunk) => {
      try {
        const parts: Array<{ inlineData: { mimeType: string; data: string } } | string> = [];
        parts.push(`Bạn là hệ thống OCR & nhận diện FORM REUP YouTube->TikTok siêu chính xác.
[VIDEO YOUTUBE GỐC CẦN TÌM REUP]
- Tiêu đề gốc: ${youtube.title}
- Nhân vật / Show / Thực thể chính: ${characters.length > 0 ? characters.join(", ") : "(theo tiêu đề)"}
- 4 lớp từ khóa:
  + Lớp 1: ${(keywords?.layer1 ?? []).join(" | ") || youtube.title}
  + Lớp 2: ${(keywords?.layer2 ?? []).join(" | ") || ""}
  + Lớp 3 (Nhân vật/Part): ${(keywords?.layer3 ?? []).join(" | ") || ""}
  + Lớp 4 (Hook): ${(keywords?.layer4 ?? []).join(" | ") || ""}
- Tóm tắt: ${summaryVi}

Hãy xem KỸ TỪNG ẢNH BÌA TIKTOK bên dưới (gắn nhãn CANDIDATE #index) và trả về JSON cho ĐẦY ĐỦ các index đó:
1. ocrText: Đọc NGUYÊN VĂN toàn bộ chữ to/tiêu đề/Part in trên ảnh (VD: "ADULT CARTOONS THAT SHOULD NOT EXIST | Part 1/5"). Không bịa chữ nếu ảnh không có chữ!
2. reupTemplateMatched (boolean): TRUE nếu ảnh đúng Form Reup chuẩn (khung dọc 9:16 có nền đen/caro/màu/blur trên-dưới + chữ tiêu đề to ở trên + khung video/ảnh ngang 4:3 hoặc 16:9 ở giữa + hoặc có chữ Part 1/Part 2/Part 1/5).
3. isTalkingHead (boolean): TRUE nếu là NGƯỜI THẬT quay mặt nói trực tiếp trước camera (vlog, face-cam, reviewer, green-screen bình luận) — KHÔNG tính mặt người/nhân vật nằm trong khung video YouTube bị cắt dán vào giữa form reup!
4. isForeignLanguage (boolean): ${isYouTubeVietnameseVideo(youtube) ? "TRUE nếu video hoàn toàn không phải tiếng Việt." : "QUAN TRỌNG: Video YouTube gốc là TIẾNG ANH -> đặt isForeignLanguage = TRUE nếu trên ảnh bìa hoặc phụ đề in sẵn có CHỮ TIẾNG VIỆT (Vietsub / Sub Việt) hoặc ngôn ngữ khác tiếng Anh (Tây Ban Nha, Bồ Đào Nha, Pháp, Ả Rập, Trung, Nga...)!"}
5. titleOrTopicMatchScore (0-100):
   - 90–100: Chữ OCR in trên ảnh khớp TRỰC TIẾP tiêu đề gốc YouTube (hoặc đổi chữ rất sát nghĩa, CÙNG NGÔN NGỮ gốc) — ĐẶC BIỆT nếu có thêm "Part 1/2/3/1/5" hoặc đúng Form Reup chuẩn -> BẮT BUỘC chấm 92–99%!
   - 65–89: Chữ OCR / hình ảnh khớp rõ nhân vật/câu chuyện/show cụ thể của video YouTube gốc (CÙNG NGÔN NGỮ gốc).
   - 0: Nếu isTalkingHead = true HOẶC isForeignLanguage = true (VD clip sub Việt khi YouTube gốc là tiếng Anh) -> bắt buộc 0!
   - 0–45: Chữ OCR không liên quan hoặc ảnh hoàn toàn khác chủ đề.
6. visualReason: 1 câu tiếng Việt ngắn gọn nêu rõ chữ OCR đọc được và lý do có trùng hay không.`);

        for (const item of chunk) {
          parts.push(`--- CANDIDATE #${item.idx} (Caption: ${candidates[item.idx].title.slice(0, 90)}) ---`);
          parts.push({ inlineData: item.img });
        }

        const res = await callWithModelFallback((model) =>
          ai.models.generateContent({
            model,
            contents: parts,
            config: {
              temperature: 0.05,
              responseMimeType: "application/json",
              responseSchema,
            },
          })
        );

        const parsed = JSON.parse((res.text ?? "").trim()) as { items?: BatchCoverOcrEntry[] };
        const ytIsVi = isYouTubeVietnameseVideo(youtube);
        for (const entry of parsed.items ?? []) {
          if (typeof entry.index === "number" && chunk.some((c) => c.idx === entry.index)) {
            const cleanOcr = String(entry.ocrText ?? "").trim().slice(0, 200);
            const isForeign =
              Boolean(entry.isForeignLanguage) ||
              (!ytIsVi && hasVietnameseOrForeignSubText(cleanOcr));
            const rejected = Boolean(entry.isTalkingHead) || isForeign;
            resultMap.set(entry.index, {
              index: entry.index,
              ocrText: cleanOcr,
              reupTemplateMatched: Boolean(entry.reupTemplateMatched) && !rejected,
              isTalkingHead: Boolean(entry.isTalkingHead),
              isForeignLanguage: isForeign,
              titleOrTopicMatchScore: rejected
                ? 0
                : Math.max(0, Math.min(100, Math.round(Number(entry.titleOrTopicMatchScore) || 0))),
              visualReason: String(entry.visualReason ?? "").trim(),
            });
          }
        }
      } catch (err) {
        console.warn("[Gemini:batchOcrCovers] chunk failed:", err instanceof Error ? err.message : String(err));
      }
    })
  );

  return resultMap;
}

export async function verifyTikTokMatches(
  apiKey: string,
  youtube: YouTubeMetadata,
  summaryVi: string,
  candidates: RawTikTokCandidate[],
  keywords?: KeywordLayers
): Promise<{
  matches: VerifiedTikTokMatch[];
  overallStatus: OverallStatus;
  statusReason: string;
}> {
  const characters = keywords?.characters ?? [];
  // Tiết kiệm 100% token: không có ứng viên TikTok nào thì bỏ qua Call #2
  if (candidates.length === 0) {
    if (youtube.officialTikTokHandle || youtube.officialTikTokUrl) {
      return {
        matches: [],
        overallStatus: "OFFICIAL_TIKTOK",
        statusReason: `Phát hiện tài khoản TikTok chính chủ (${youtube.officialTikTokHandle ?? youtube.officialTikTokUrl}) trong mô tả YouTube, chưa thấy clip cắt trùng khớp.`,
      };
    }
    return {
      matches: [],
      overallStatus: "NOT_FOUND",
      statusReason: "Chưa tìm thấy clip TikTok nào trùng khớp qua bộ từ khóa 4 lớp.",
    };
  }

  const ai = createClient(apiKey);

  // BƯỚC ĐỘT PHÁ: Quét OCR ảnh bìa HÀNG LOẠT cho tới 18 clip TikTok TRƯỚC KHI lọc text!
  // Nhờ vậy clip reup giấu tiêu đề gốc vào chữ trên video (VD: "ADULT CARTOONS THAT SHOULD NOT EXIST | Part 1/5") dù caption viết khác & chỉ có 50 tim vẫn bị bắt dính 100%!
  const batchOcrMap = await batchOcrCandidateCovers(ai, youtube, summaryVi, candidates, keywords);

  const candidatesPayload = candidates.map((c, idx) => {
    const ocr = batchOcrMap.get(idx);
    return {
      index: idx,
      authorHandle: c.authorHandle,
      authorNickName: c.authorNickName ?? null,
      title: c.title.slice(0, 130),
      snippet: c.snippet.slice(0, 180),
      matchedLayer: c.matchedLayer,
      playCount: c.playCount ?? null,
      diggCount: c.diggCount ?? null,
      createTimeISO: c.createTimeISO?.slice(0, 10) ?? null,
      isPostedAfterYouTube: c.isPostedAfterYouTube ?? null,
      isRecentReupTrack: c.isRecentReupTrack ?? false,
      searchRank: c.searchRank ?? null,
      hasCoverImage: Boolean(c.coverUrl),
      isHashtagOnlyCaption: isHashtagOnlyOrMinimalCaption(c.title),
      coverOcrText: ocr?.ocrText || null,
      coverReupForm: ocr?.reupTemplateMatched ?? null,
      coverIsTalkingHead: ocr?.isTalkingHead ?? null,
      coverOcrScore: ocr?.titleOrTopicMatchScore ?? null,
    };
  });

  const prompt = `Bạn là hệ thống phát hiện REUP / CẮT PART trung thực giữa YouTube và TikTok.
Mục tiêu ở bước phân tích này:
(1) ĐẶC BIỆT CHÚ Ý TRƯỜNG "coverOcrText", "coverReupForm", "coverOcrScore" (chữ OCR thật vừa đọc trực tiếp trên ảnh bìa video TikTok!):
    - Rất nhiều kênh reup ghi CAPTION khác hẳn tiêu đề gốc (VD: chỉ ghi tên 1 nhân vật/show phụ + hashtag), NHƯNG trên ảnh bìa video (coverOcrText) lại in NGUYÊN VĂN tiêu đề YouTube gốc + "Part 1/5"!
    - Nếu coverOcrText khớp tiêu đề YouTube gốc / 4 lớp từ khóa / tên nhân vật (hoặc coverOcrScore >= 85) -> BẮT BUỘC chấm 90–99% (HIGH, isLikelyDirectReup = true) bất kể caption viết gì hay chỉ có 10-50 tim!
(2) Nếu coverIsTalkingHead === true (người thật quay mặt nói trực tiếp trước camera) -> chấm 0% LOW để bỏ qua luôn!
(3) Giữ lại các clip còn lại có khả năng liên quan (caption ngắn/hashtag/cùng nhân vật) ở mức MEDIUM (45-70%) để bước 4 tải Audio nghe trực tiếp kiểm chứng.
(4) Loại bỏ clip chắc chắn hoàn toàn khác lĩnh vực/khác hẳn nhân vật (< 35%).

[VIDEO YOUTUBE GỐC]
- Tiêu đề: ${youtube.title}
- Kênh: ${youtube.channel}
- Nhân vật / Thực thể chính: ${characters.length > 0 ? characters.join(", ") : "(theo tiêu đề)"}
- Từ khóa 4 lớp:
  + Lớp 1: ${(keywords?.layer1 ?? []).join(" | ") || youtube.title}
  + Lớp 2: ${(keywords?.layer2 ?? []).join(" | ") || "Không có"}
  + Lớp 3 (Nhân vật/Part): ${(keywords?.layer3 ?? []).join(" | ") || "Không có"}
  + Lớp 4 (Hook): ${(keywords?.layer4 ?? []).join(" | ") || "Không có"}
- Ngày đăng YouTube: ${youtube.uploadDate ?? "Không rõ"}
- Tóm tắt nội dung: ${summaryVi}
- Hook 15s đầu: ${youtube.hook15s || "Không có"}
- Trích đoạn nội dung chính: ${youtube.summaryExcerpt.slice(0, 800) || "Không có"}
- TikTok chính chủ trong mô tả: ${youtube.officialTikTokHandle ?? "Không có"}

[DANH SÁCH KẾT QUẢ TIKTOK TÌM ĐƯỢC (ĐÃ KÈM CHỮ OCR TRÊN ẢNH BÌA)]
${JSON.stringify(candidatesPayload)}

[QUY TẮC CHẤM ĐIỂM]
1. 85–99% (HIGH, isLikelyDirectReup = true):
   - coverOcrText in trên ảnh bìa trùng/rất sát tiêu đề YouTube gốc hoặc bộ 4 lớp từ khóa (đặc biệt kèm Part 1/2/3/1/5 hoặc coverReupForm === true).
   - HOẶC caption/snippet khớp rõ ràng tiêu đề gốc, câu Hook, hoặc cặp nhân vật + sự kiện cụ thể của video YouTube VÀ đăng sau YouTube.
   - Hoặc tài khoản TikTok chính chủ (isOfficialAccount = true).
2. 45–79% (MEDIUM — GIỮ LẠI ĐỂ BƯỚC 4 TẢI AUDIO NGHE TRỰC TIẾP):
   - Clip cùng chủ đề/nhân vật hoặc caption ngắn/hashtag cần nghe audio mới biết chắc có reup kịch bản hay không -> chấm 45–68%, isLikelyDirectReup = false.
   - Clip cũ đăng trước YouTube (isPostedAfterYouTube === false) nhưng cùng chủ đề -> tối đa 58%, isLikelyDirectReup = false, ghi rõ "(Cũ hơn YouTube)".
3. 0–39% (LOW — LOẠI BỎ):
   - coverIsTalkingHead === true (người thật nói trực tiếp) -> chấm 0%.
   - Hoàn toàn khác chủ đề/nhân vật -> chấm 0–35%.
4. Mỗi ứng viên trả về:
   - index, matchScore (0-100), confidence ("HIGH"|"MEDIUM"|"LOW"), isOfficialAccount (boolean), isLikelyDirectReup (boolean), reason (1 câu ngắn tiếng Việt nêu đúng bằng chứng thật từ OCR ảnh bìa hoặc caption).`;

  const response = await callWithModelFallback((model) =>
    ai.models.generateContent({
      model,
      contents: prompt,
      config: {
        temperature: 0.1,
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            evaluations: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  index: { type: Type.INTEGER },
                  matchScore: { type: Type.INTEGER },
                  confidence: { type: Type.STRING, enum: ["HIGH", "MEDIUM", "LOW"] },
                  isOfficialAccount: { type: Type.BOOLEAN },
                  isLikelyDirectReup: { type: Type.BOOLEAN },
                  reason: { type: Type.STRING },
                },
                required: [
                  "index",
                  "matchScore",
                  "confidence",
                  "isOfficialAccount",
                  "isLikelyDirectReup",
                  "reason",
                ],
              },
            },
          },
          required: ["evaluations"],
        },
      },
    })
  );

  const rawText = response.text?.trim() ?? "";
  if (!rawText) {
    throw new Error("Gemini không trả về kết quả đối chiếu.");
  }

  const parsed = JSON.parse(rawText) as {
    evaluations: {
      index: number;
      matchScore: number;
      confidence: MatchConfidence;
      isOfficialAccount: boolean;
      isLikelyDirectReup?: boolean;
      reason: string;
    }[];
  };

  const officialLower = youtube.officialTikTokHandle?.toLowerCase() ?? null;
  const kept: VerifiedTikTokMatch[] = [];
  const evaluatedIndices = new Set<number>();

  for (const ev of parsed.evaluations ?? []) {
    const src = candidates[ev.index];
    if (!src) continue;
    evaluatedIndices.add(ev.index);
    const ocr = batchOcrMap.get(ev.index);

    const isOfficial =
      Boolean(ev.isOfficialAccount) ||
      Boolean(officialLower && src.authorHandle?.toLowerCase() === officialLower);

    // Nếu Batch Vision OCR xác nhận người thật quay mặt nói trực tiếp HOẶC khác ngôn ngữ (VD sub Việt khi video gốc tiếng Anh) -> bỏ qua luôn!
    const ytIsVi = isYouTubeVietnameseVideo(youtube);
    if (
      !isOfficial &&
      (ocr?.isTalkingHead ||
        ocr?.isForeignLanguage ||
        (!ytIsVi && hasVietnameseOrForeignSubText(src.title)) ||
        (!ytIsVi && hasVietnameseOrForeignSubText(ocr?.ocrText)))
    ) {
      continue;
    }

    let score = Math.max(0, Math.min(100, Math.round(ev.matchScore)));
    const isOcrConfirmedReup =
      Boolean(ocr) &&
      !ocr!.isTalkingHead &&
      src.isPostedAfterYouTube !== false &&
      (ocr!.titleOrTopicMatchScore >= 85 ||
        (ocr!.reupTemplateMatched && ocr!.titleOrTopicMatchScore >= 75));

    if (isOcrConfirmedReup && ocr) {
      score = Math.max(score, Math.max(90, ocr.titleOrTopicMatchScore));
    } else if (ocr && ocr.titleOrTopicMatchScore >= 60) {
      score = Math.max(score, ocr.titleOrTopicMatchScore);
    }

    // Clip Top #1-#5 mới đăng (đặc biệt caption ngắn/toàn hashtag) vẫn giữ ở mức MEDIUM (55%) để Bước 4 tải Audio kiểm chứng thật
    const needsVisualAudioCheck =
      !isOfficial &&
      !isOcrConfirmedReup &&
      src.url.includes("/video/") &&
      src.isPostedAfterYouTube !== false &&
      (src.searchRank ?? 99) <= 5 &&
      (isHashtagOnlyOrMinimalCaption(src.title) || Boolean(src.isRecentReupTrack));

    let isLikelyDirectReup =
      (Boolean(ev.isLikelyDirectReup) || isOcrConfirmedReup) &&
      score >= 75 &&
      src.isPostedAfterYouTube !== false &&
      !isOfficial;

    if (src.isPostedAfterYouTube === false && !isOfficial && score > 60) {
      isLikelyDirectReup = false;
      score = 60;
    }

    if (
      src.isPostedAfterYouTube === undefined &&
      !src.isRecentReupTrack &&
      !isOfficial &&
      !isOcrConfirmedReup &&
      isOlderThanDays(src.createTimeISO, 90) &&
      score < 90
    ) {
      isLikelyDirectReup = false;
      score = Math.min(score, 62);
    }

    if (needsVisualAudioCheck && score < 55) {
      score = 55;
    }

    const confidence: MatchConfidence =
      score >= 75 ? "HIGH" : score >= 40 ? "MEDIUM" : "LOW";

    if (confidence === "LOW" && !isOfficial) continue;

    // Gắn sẵn kết quả OCR ảnh bìa nếu Batch Vision OCR đã bắt dính chữ tiêu đề trùng khớp!
    const preDeepVerify: DeepVerifyResult | undefined =
      isOcrConfirmedReup && ocr
        ? {
            verdict: "EXACT_REUP",
            method: "ocr_gemini",
            score: Math.max(90, ocr.titleOrTopicMatchScore),
            ocrText: ocr.ocrText || null,
            reupTemplateMatched: ocr.reupTemplateMatched,
            isTalkingHead: false,
            matchedQuote: ocr.ocrText || null,
            tikTokExcerpt: ocr.ocrText || null,
            explanation:
              ocr.visualReason ||
              `OCR ảnh bìa đọc được "${ocr.ocrText}" — khớp trực tiếp với video YouTube gốc.`,
          }
        : undefined;

    kept.push({
      url: src.url,
      title: src.title,
      snippet: src.snippet,
      authorHandle: src.authorHandle,
      authorNickName: src.authorNickName ?? null,
      matchScore: score,
      confidence,
      reason:
        isOcrConfirmedReup && ocr?.ocrText
          ? `OCR ảnh bìa khớp trực tiếp: "${ocr.ocrText}"${ocr.reupTemplateMatched ? " (Form Reup chuẩn)" : ""}`
          : needsVisualAudioCheck && score <= 55
            ? `${ev.reason?.trim() || "Caption ngắn/hashtag ở Top tìm kiếm TikTok"} (Đưa vào nghe Audio kiểm chứng thật)`
            : ev.reason?.trim() || "Có dấu hiệu liên quan nội dung.",
      isOfficialAccount: isOfficial,
      isLikelyDirectReup,
      isPostedAfterYouTube: src.isPostedAfterYouTube,
      isRecentReupTrack: src.isRecentReupTrack,
      searchRank: src.searchRank,
      coverUrl: src.coverUrl ?? null,
      subtitleUrl: src.subtitleUrl ?? null,
      deepVerify: preDeepVerify,
      matchedLayer: src.matchedLayer,
      playCount: src.playCount,
      diggCount: src.diggCount,
      createTimeISO: src.createTimeISO,
      source: src.source,
    });
  }

  // Lưới an toàn: nếu Gemini text bỏ sót 1 clip mà Batch Vision OCR ĐÃ BẮT DÍNH chữ tiêu đề trên ảnh bìa -> BẮT BUỘC giữ lại và đẩy lên TOP #1!
  for (const [idx, ocr] of batchOcrMap.entries()) {
    if (evaluatedIndices.has(idx)) continue;
    if (ocr.isTalkingHead || ocr.isForeignLanguage || ocr.titleOrTopicMatchScore < 65) continue;
    const src = candidates[idx];
    if (!src || src.isPostedAfterYouTube === false) continue;
    const isExact = ocr.titleOrTopicMatchScore >= 85 || (ocr.reupTemplateMatched && ocr.titleOrTopicMatchScore >= 75);
    const score = isExact ? Math.max(90, ocr.titleOrTopicMatchScore) : ocr.titleOrTopicMatchScore;
    kept.push({
      url: src.url,
      title: src.title,
      snippet: src.snippet,
      authorHandle: src.authorHandle,
      authorNickName: src.authorNickName ?? null,
      matchScore: score,
      confidence: score >= 75 ? "HIGH" : "MEDIUM",
      reason: `OCR ảnh bìa phát hiện chữ trùng khớp: "${ocr.ocrText}"`,
      isOfficialAccount: false,
      isLikelyDirectReup: isExact,
      isPostedAfterYouTube: src.isPostedAfterYouTube,
      isRecentReupTrack: src.isRecentReupTrack,
      searchRank: src.searchRank,
      coverUrl: src.coverUrl ?? null,
      subtitleUrl: src.subtitleUrl ?? null,
      deepVerify: isExact
        ? {
            verdict: "EXACT_REUP",
            method: "ocr_gemini",
            score,
            ocrText: ocr.ocrText || null,
            reupTemplateMatched: ocr.reupTemplateMatched,
            isTalkingHead: false,
            matchedQuote: ocr.ocrText || null,
            tikTokExcerpt: ocr.ocrText || null,
            explanation: ocr.visualReason || `OCR ảnh bìa đọc được "${ocr.ocrText}" khớp trực tiếp YouTube gốc.`,
          }
        : undefined,
      matchedLayer: src.matchedLayer,
      playCount: src.playCount,
      diggCount: src.diggCount,
      createTimeISO: src.createTimeISO,
      source: src.source,
    });
    evaluatedIndices.add(idx);
  }

  // Lưới an toàn: nếu Gemini bỏ sót clip Top #1-#3 có caption toàn hashtag -> giữ ở mức 55% MEDIUM để Bước 4 OCR & nghe Audio xác minh thật
  for (let idx = 0; idx < candidates.length; idx++) {
    if (evaluatedIndices.has(idx)) continue;
    const src = candidates[idx];
    if (
      src.url.includes("/video/") &&
      src.isPostedAfterYouTube !== false &&
      (src.searchRank ?? 99) <= 3 &&
      isHashtagOnlyOrMinimalCaption(src.title)
    ) {
      kept.push({
        url: src.url,
        title: src.title,
        snippet: src.snippet,
        authorHandle: src.authorHandle,
        authorNickName: src.authorNickName ?? null,
        matchScore: 55,
        confidence: "MEDIUM",
        reason: `Top #${src.searchRank} TikTok với caption ngắn/hashtag — cần OCR ảnh bìa & nghe Audio kiểm chứng.`,
        isOfficialAccount: false,
        isLikelyDirectReup: false,
        isPostedAfterYouTube: src.isPostedAfterYouTube,
        isRecentReupTrack: src.isRecentReupTrack,
        searchRank: src.searchRank,
        coverUrl: src.coverUrl ?? null,
        subtitleUrl: src.subtitleUrl ?? null,
        matchedLayer: src.matchedLayer,
        playCount: src.playCount,
        diggCount: src.diggCount,
        createTimeISO: src.createTimeISO,
        source: src.source,
      });
    }
  }

  // Ưu tiên Chính chủ -> Reup trực tiếp -> Đăng sau YouTube / Top tìm kiếm -> Điểm cao
  kept.sort((a, b) => {
    const aPrio = a.isOfficialAccount
      ? 5
      : a.isLikelyDirectReup && a.isPostedAfterYouTube === true
        ? 4
        : a.isLikelyDirectReup
          ? 3
          : a.isPostedAfterYouTube !== false
            ? 2
            : 1;
    const bPrio = b.isOfficialAccount
      ? 5
      : b.isLikelyDirectReup && b.isPostedAfterYouTube === true
        ? 4
        : b.isLikelyDirectReup
          ? 3
          : b.isPostedAfterYouTube !== false
            ? 2
            : 1;
    if (aPrio !== bPrio) return bPrio - aPrio;
    if (b.matchScore !== a.matchScore) return b.matchScore - a.matchScore;
    return (a.searchRank ?? 99) - (b.searchRank ?? 99);
  });

  const hasOfficialMatch = kept.some((m) => m.isOfficialAccount);
  const hasOfficialInDesc = Boolean(youtube.officialTikTokHandle || youtube.officialTikTokUrl);
  const directReupCount = kept.filter((m) => m.isLikelyDirectReup).length;

  let overallStatus: OverallStatus;
  let statusReason: string;

  if (hasOfficialMatch) {
    overallStatus = "OFFICIAL_TIKTOK";
    statusReason = `Kênh chính chủ đã có TikTok và tìm thấy ${kept.length} clip liên quan (cao nhất ${kept[0].matchScore}%).`;
  } else if (directReupCount > 0) {
    overallStatus = "SUSPECTED_REUP";
    statusReason = `Phát hiện ${directReupCount} clip nghi reup trực tiếp cùng ${kept.length - directReupCount} clip liên quan (cao nhất ${kept[0].matchScore}%).`;
  } else if (kept.length > 0) {
    overallStatus = "SUSPECTED_REUP";
    statusReason = `Tìm thấy ${kept.length} clip liên quan cần đối chiếu OCR/Audio (cao nhất ${kept[0].matchScore}%).`;
    if (hasOfficialInDesc) {
      statusReason += ` Lưu ý: mô tả YouTube cũng có link TikTok chính chủ (${youtube.officialTikTokHandle ?? "có link"}).`;
    }
  } else if (hasOfficialInDesc) {
    overallStatus = "OFFICIAL_TIKTOK";
    statusReason = `Phát hiện TikTok chính chủ (${youtube.officialTikTokHandle ?? youtube.officialTikTokUrl}) trong mô tả YouTube; các kết quả khác đều khác nội dung.`;
  } else {
    overallStatus = "NOT_FOUND";
    statusReason = `Đã quét ${candidates.length} kết quả TikTok nhưng đều khác nội dung — chưa thấy clip trùng.`;
  }

  return {
    matches: kept,
    overallStatus,
    statusReason,
  };
}

function parseVttText(vtt: string): string {
  const lines = vtt.split(/\r?\n/);
  const out: string[] = [];
  let prev = "";
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (
      line.startsWith("WEBVTT") ||
      line.startsWith("NOTE") ||
      line.startsWith("Kind:") ||
      line.startsWith("Language:")
    ) {
      continue;
    }
    if (line.includes("-->") || /^\d+$/.test(line)) continue;
    const clean = line
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (clean && clean !== prev) {
      out.push(clean);
      prev = clean;
    }
  }
  return out.join(" ").trim();
}

async function fetchApifySubtitleText(subtitleUrl?: string | null): Promise<string | null> {
  if (!subtitleUrl) return null;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8_000);
    try {
      const res = await fetch(subtitleUrl, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        },
        signal: controller.signal,
      });
      if (!res.ok) return null;
      const raw = await res.text();
      const parsed = parseVttText(raw);
      return parsed.length >= 20 ? parsed.slice(0, 6000) : null;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return null;
  }
}

async function fetchCoverImageInlineData(
  coverUrl?: string | null
): Promise<{ mimeType: string; data: string } | null> {
  if (!coverUrl) return null;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8_000);
    try {
      const res = await fetch(coverUrl, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
          Referer: "https://www.tiktok.com/",
        },
        signal: controller.signal,
      });
      if (!res.ok) return null;
      const contentType = (res.headers.get("content-type") || "image/jpeg").split(";")[0].trim();
      if (!contentType.startsWith("image/")) return null;
      const ab = await res.arrayBuffer();
      if (ab.byteLength === 0 || ab.byteLength > 2 * 1024 * 1024) return null;
      return {
        mimeType: contentType,
        data: Buffer.from(ab).toString("base64"),
      };
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return null;
  }
}

async function fetchYouTubeThumbInlineData(
  youtube: YouTubeMetadata
): Promise<{ mimeType: string; data: string } | null> {
  const url = youtube.videoId
    ? `https://i.ytimg.com/vi/${youtube.videoId}/mqdefault.jpg`
    : youtube.thumbnail;
  if (!url) return null;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6_000);
    try {
      const res = await fetch(url, { signal: controller.signal });
      if (!res.ok) return null;
      const contentType = (res.headers.get("content-type") || "image/jpeg").split(";")[0].trim();
      if (!contentType.startsWith("image/")) return null;
      const ab = await res.arrayBuffer();
      if (ab.byteLength === 0 || ab.byteLength > 1024 * 1024) return null;
      return {
        mimeType: contentType,
        data: Buffer.from(ab).toString("base64"),
      };
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return null;
  }
}

async function deepVerifySingleMatch(
  ai: GoogleGenAI,
  youtube: YouTubeMetadata,
  summaryVi: string,
  match: VerifiedTikTokMatch,
  options?: {
    fastOnly?: boolean;
    keywords?: KeywordLayers;
    ytThumbInline?: { mimeType: string; data: string } | null;
  }
): Promise<DeepVerifyResult> {
  const fastOnly = Boolean(options?.fastOnly);
  const keywords = options?.keywords;
  const characters = keywords?.characters ?? [];
  const ytThumbInline = options?.ytThumbInline ?? null;

  // Chỉ soi sâu link clip /video/ cụ thể
  if (!match.url.includes("/video/")) {
    return {
      verdict: "FAILED",
      method: "failed",
      score: match.matchScore,
      explanation: "Link không phải video TikTok đơn lẻ (profile hoặc bài ảnh), bỏ qua soi sâu.",
    };
  }

  // Vòng 1 siêu tốc (~1-2s): Tận dụng link phụ đề Apify + ảnh bìa coverUrl (KHÔNG cần spawn Python/yt-dlp!)
  const [apifySubtitle, coverInline] = await Promise.all([
    fetchApifySubtitleText(match.subtitleUrl),
    fetchCoverImageInlineData(match.coverUrl),
  ]);

  let extracted: Awaited<ReturnType<typeof extractTikTokContent>> | null = null;
  if (!apifySubtitle && !fastOnly) {
    extracted = await extractTikTokContent(match.url);
  }

  const effectiveSubtitle =
    apifySubtitle || (extracted?.method === "subtitle" ? extracted.transcript : null);

  const hasMediaFile = extracted?.method === "audio_gemini";
  if (!effectiveSubtitle && !hasMediaFile && !coverInline) {
    return {
      verdict: "FAILED",
      method: "failed",
      score: match.matchScore,
      explanation:
        (extracted && "error" in extracted ? extracted.error : null) ||
        "Không thể đọc phụ đề, audio hoặc ảnh bìa của clip TikTok này.",
    };
  }

  const ytScript = (youtube.fullTranscript || youtube.summaryExcerpt || youtube.description || "").slice(
    0,
    12000
  );

  const sharedInstructions = `Bạn là chuyên gia pháp y hình ảnh, OCR & âm thanh đối chiếu 1-1 giữa video YouTube gốc và 1 clip TikTok.
NGUYÊN TẮC TRUNG THỰC:
- Đối chiếu TRỰC TIẾP chữ OCR đọc được trên hình ảnh + lời thoại/audio nghe được trong clip TikTok với bộ từ khóa 4 lớp, tên nhân vật và transcript/audio của video YouTube gốc.
- KHÔNG bịa chữ OCR hay lời thoại không có thật! Phân tích lý do rõ ràng, cụ thể xem có trùng hay không để hiển thị ngay dưới video cho người dùng kiểm chứng.

[VIDEO YOUTUBE GỐC]
- Tiêu đề: ${youtube.title}
- Kênh: ${youtube.channel}
- Nhân vật / Thực thể chính trong video: ${characters.length > 0 ? characters.join(", ") : "(theo tiêu đề)"}
- Bộ từ khóa 4 lớp đã rút trích:
  + Lớp 1 (Tiêu đề gốc): ${(keywords?.layer1 ?? []).join(" | ") || youtube.title}
  + Lớp 2 (Giật tít / biến tấu): ${(keywords?.layer2 ?? []).join(" | ") || "Không có"}
  + Lớp 3 (Tên nhân vật + lõi/Part): ${(keywords?.layer3 ?? []).join(" | ") || "Không có"}
  + Lớp 4 (Hook 15s đầu): ${(keywords?.layer4 ?? []).join(" | ") || "Không có"}
- Ngày đăng YouTube: ${youtube.uploadDate ?? "Không rõ"}
- Tóm tắt: ${summaryVi}
- Transcript / Audio YouTube gốc:
"""
${ytScript || "(Video YouTube không có transcript — đối chiếu theo tiêu đề, bộ 4 lớp từ khóa, tên nhân vật, tóm tắt, thumbnail YouTube và chữ OCR trên ảnh bìa/video TikTok)"}
"""

[THÔNG TIN CLIP TIKTOK ĐANG SOI]
- Tài khoản: ${match.authorNickName ? `${match.authorNickName} (${match.authorHandle ?? ""})` : match.authorHandle ?? "Không rõ"}
- Ngày đăng TikTok: ${match.createTimeISO?.slice(0, 10) ?? "Không rõ"}
- Caption TikTok: ${(extracted && "caption" in extracted ? extracted.caption : "") || match.title}

[RULE 1 — BỎ QUA NGƯỜI THẬT QUAY MẶT NÓI TRỰC TIẾP TRƯỚC CAMERA (isTalkingHead = true)]
- Nếu clip TikTok là NGƯỜI THẬT tự quay mặt nói trực tiếp vào ống kính (face-cam, vlog, reviewer ngồi nói trước micro, green-screen đứng góc màn hình bình luận trực tiếp) -> đặt isTalkingHead = true, verdict = "TALKING_HEAD_IGNORED", score = 0 và giải thích ngắn gọn trong explanation.
- CHÚ Ý PHÂN BIỆT: Nếu gương mặt người thật nằm BÊN TRONG khung video ngang 4:3 hoặc 16:9 của bài báo/video YouTube gốc được cắt ghép vào giữa form reup dọc 9:16 (có viền trên-dưới + banner tiêu đề trên + chữ Part) thì ĐÓ LÀ FORM REUP, KHÔNG phải talking-head (isTalkingHead = false)!

[RULE 2 — NHẬN DIỆN FORM REUP CƠ BẢN BẰNG OCR (reupTemplateMatched = true)]
- Form Reup chuẩn trên TikTok có các dấu hiệu:
  1. Khung dọc 9:16 có nền/viền trên và dưới (nền đen, nền caro/họa tiết, nền màu hoặc nền blur).
  2. Khung chữ nhật ngang (16:9 hoặc 4:3) ở giữa chứa cảnh video / bài báo / ảnh cắt từ video YouTube gốc (có thể kèm nút/chữ "START" hoặc phụ đề karaoke).
  3. Banner / chữ tiêu đề in ở phần trên (hộp trắng bo góc hoặc chữ nổi viền đậm) khớp hoặc gần nghĩa với 4 lớp từ khóa / tên nhân vật YouTube.
  4. Thường có nhãn "part 1", "part 2", "part 11", "pt 1"...
- Đọc nguyên văn toàn bộ chữ in trên khung hình vào trường ocrText (nếu không có chữ trên hình thì để "").

[RULE 3 — KHỚP ĐÚNG NGÔN NGỮ VIDEO GỐC (isForeignLanguage)]
- ${isYouTubeVietnameseVideo(youtube) ? "Video YouTube gốc là tiếng Việt." : "Video YouTube gốc là 100% TIẾNG ANH -> NẾU clip TikTok có phụ đề tiếng Việt (Vietsub / Sub Việt), chữ tiếng Việt in trên khung hình, giọng thuyết minh tiếng Việt hoặc dịch sang ngôn ngữ khác tiếng Anh (Tây Ban Nha, Bồ Đào Nha, Pháp, Ả Rập...) -> BẮT BUỘC đặt isForeignLanguage = true, verdict = \"UNRELATED\", score = 0 để LOẠI BỎ HOÀN TOÀN!"}

[PHÂN LOẠI — verdict]
- "TALKING_HEAD_IGNORED" (score = 0, isTalkingHead = true): Người thật quay mặt nói trực tiếp trước camera -> bỏ qua luôn!
- "EXACT_REUP" (score 85-100): Giọng nói / audio / phụ đề HOẶC chữ OCR in trên khung hình (CÙNG NGÔN NGỮ video gốc, đặc biệt đúng form reup + banner/Part) trùng trực tiếp với video YouTube gốc / bộ từ khóa 4 lớp / tên nhân vật, kể cả đã cắt ghép, tua tốc độ hay đổi tiêu đề lách.
- "SCRIPT_COPY" (score 70-84): Tự đọc lại bằng CÙNG NGÔN NGỮ video gốc và sao chép sát kịch bản, tên nhân vật, ví dụ và lập luận từ video YouTube gốc (KHÔNG phải talking-head tự quay, KHÔNG phải clip sub Việt/dịch ngôn ngữ khác khi YouTube là tiếng Anh).
- "SAME_TOPIC_ONLY" (score 40-65): Cùng chủ đề / nhân vật chung nhưng nội dung, góc nhìn hoặc cảnh quay khác — không phải cắt từ video YouTube này (hoặc đăng trước YouTube).
- "UNRELATED" (score 0-35): Khác nội dung, hoặc khác ngôn ngữ (isForeignLanguage = true, VD clip sub Việt khi YouTube gốc tiếng Anh).

Trả về JSON gồm:
- verdict: "EXACT_REUP" | "SCRIPT_COPY" | "SAME_TOPIC_ONLY" | "TALKING_HEAD_IGNORED" | "UNRELATED"
- score: số nguyên 0-100 (TALKING_HEAD_IGNORED hoặc isForeignLanguage = 0)
- isTalkingHead: boolean
- isForeignLanguage: boolean
- reupTemplateMatched: boolean
- ocrText: nguyên văn chữ OCR đọc được trên hình ảnh TikTok (tối đa 180 ký tự; không thấy chữ để "")
- matchedQuote: trích dẫn 1 câu thoại nghe được hoặc dòng chữ OCR khớp với YouTube (tối đa 160 ký tự, không khớp để "")
- tikTokExcerpt: tóm tắt 1 câu ngắn nội dung thực tế nhìn/nghe được trong clip TikTok (tối đa 160 ký tự)
- explanation: 1-2 câu tiếng Việt phân tích rõ lý do CÓ TRÙNG hay KHÔNG TRÙNG (nêu rõ căn cứ từ chữ OCR, giọng đọc/audio, tên nhân vật, hoặc form reup).`;

  const responseSchema = {
    type: Type.OBJECT,
    properties: {
      verdict: {
        type: Type.STRING,
        enum: ["EXACT_REUP", "SCRIPT_COPY", "SAME_TOPIC_ONLY", "TALKING_HEAD_IGNORED", "UNRELATED"],
      },
      score: { type: Type.INTEGER },
      isTalkingHead: { type: Type.BOOLEAN },
      isForeignLanguage: { type: Type.BOOLEAN },
      reupTemplateMatched: { type: Type.BOOLEAN },
      ocrText: { type: Type.STRING },
      matchedQuote: { type: Type.STRING },
      tikTokExcerpt: { type: Type.STRING },
      explanation: { type: Type.STRING },
    },
    required: [
      "verdict",
      "score",
      "isTalkingHead",
      "isForeignLanguage",
      "reupTemplateMatched",
      "ocrText",
      "matchedQuote",
      "tikTokExcerpt",
      "explanation",
    ],
  };

  type DeepModelOutput = {
    verdict: DeepVerifyVerdict;
    score: number;
    isTalkingHead: boolean;
    isForeignLanguage: boolean;
    reupTemplateMatched: boolean;
    ocrText?: string;
    matchedQuote?: string;
    tikTokExcerpt?: string;
    explanation: string;
  };

  const ytIsVi = isYouTubeVietnameseVideo(youtube);
  const normalizeModelOutput = (
    data: DeepModelOutput,
    method: DeepVerifyResult["method"],
    fallbackExcerpt: string | null,
    fallbackExplanation: string
  ): DeepVerifyResult => {
    const cleanOcr = data.ocrText?.trim() || null;
    const isTalkingHead = Boolean(data.isTalkingHead) || data.verdict === "TALKING_HEAD_IGNORED";
    const isForeign =
      Boolean(data.isForeignLanguage) ||
      (!ytIsVi &&
        (hasVietnameseOrForeignSubText(cleanOcr) ||
          hasVietnameseOrForeignSubText(effectiveSubtitle)));
    const verdict: DeepVerifyVerdict = isTalkingHead
      ? "TALKING_HEAD_IGNORED"
      : isForeign
        ? "UNRELATED"
        : data.verdict;
    const rawScore = Math.max(0, Math.min(100, Math.round(data.score)));
    const score = isTalkingHead || isForeign ? 0 : rawScore;
    return {
      verdict,
      method,
      score,
      isTalkingHead,
      reupTemplateMatched: isTalkingHead || isForeign ? false : Boolean(data.reupTemplateMatched),
      ocrText: cleanOcr,
      matchedQuote: isTalkingHead || isForeign ? null : data.matchedQuote?.trim() || null,
      tikTokExcerpt: data.tikTokExcerpt?.trim() || fallbackExcerpt,
      explanation: isForeign
        ? `Bỏ qua clip khác ngôn ngữ / có sub Việt (${data.explanation?.trim() || "không khớp ngôn ngữ tiếng Anh của video gốc"}).`
        : data.explanation?.trim() || fallbackExplanation,
    };
  };

  const buildImageParts = (): Array<{ inlineData: { mimeType: string; data: string } } | string> => {
    const parts: Array<{ inlineData: { mimeType: string; data: string } } | string> = [];
    if (ytThumbInline && coverInline) {
      parts.push("ẢNH 1 — Thumbnail video YouTube gốc (để đối chiếu khung hình):");
      parts.push({ inlineData: ytThumbInline });
      parts.push("ẢNH 2 — Ảnh bìa khung hình clip TikTok cần OCR & kiểm tra Form Reup / Talking-Head:");
      parts.push({ inlineData: coverInline });
    } else if (coverInline) {
      parts.push("ẢNH BÌA CLIP TIKTOK cần OCR & kiểm tra Form Reup / Talking-Head:");
      parts.push({ inlineData: coverInline });
    }
    return parts;
  };

  try {
    if (effectiveSubtitle) {
      const prompt = `${sharedInstructions}

[PHỤ ĐỀ (TRANSCRIPT) TRÍCH TỪ CLIP TIKTOK]
"""
${effectiveSubtitle.slice(0, 5000)}
"""${coverInline ? "\n\n(Đính kèm ảnh bìa TikTok — hãy OCR chữ in trên ảnh bìa VÀ kiểm tra xem có phải người thật quay mặt nói trực tiếp hay form reup chuẩn!)" : ""}`;

      const contents = coverInline ? [...buildImageParts(), prompt] : prompt;

      const res = await callWithModelFallback((model) =>
        ai.models.generateContent({
          model,
          contents,
          config: {
            temperature: 0.05,
            responseMimeType: "application/json",
            responseSchema,
          },
        })
      );

      const data = JSON.parse((res.text ?? "").trim()) as DeepModelOutput;
      return normalizeModelOutput(
        data,
        "subtitle",
        effectiveSubtitle.slice(0, 140),
        "Đã đối chiếu phụ đề & ảnh bìa TikTok với video YouTube."
      );
    }

    // Fallback Multimodal 1: gửi file video/audio nhẹ (<= 8MB) cho Gemini vừa nghe lời thoại vừa xem khung hình
    if (extracted?.method === "audio_gemini") {
      try {
        const fileBuf = fs.readFileSync(extracted.mediaPath);
        const base64Data = fileBuf.toString("base64");

        const prompt = `${sharedInstructions}

Hãy NGHE kỹ lời thoại, ĐỌC KỸ chữ OCR trên khung hình và KIỂM TRA xem có phải người thật nói trực tiếp trước camera (nếu có -> TALKING_HEAD_IGNORED, score = 0) hay form reup cắt từ video YouTube gốc!`;

        const contents: Array<{ inlineData: { mimeType: string; data: string } } | string> = [];
        if (ytThumbInline) {
          contents.push("Thumbnail video YouTube gốc:");
          contents.push({ inlineData: ytThumbInline });
        }
        contents.push({
          inlineData: {
            mimeType: extracted.mimeType,
            data: base64Data,
          },
        });
        contents.push(prompt);

        const res = await callWithModelFallback((model) =>
          ai.models.generateContent({
            model,
            contents,
            config: {
              temperature: 0.05,
              responseMimeType: "application/json",
              responseSchema,
            },
          })
        );

        const data = JSON.parse((res.text ?? "").trim()) as DeepModelOutput;
        return normalizeModelOutput(
          data,
          "audio_gemini",
          null,
          "Gemini đã xem/nghe trực tiếp clip TikTok và đối chiếu với YouTube gốc."
        );
      } finally {
        cleanupTikTokTempDir(extracted.tempDir);
      }
    }

    // Vòng 1 OCR ảnh bìa trực tiếp bằng Gemini Vision (method = "ocr_gemini" trung thực!)
    const prompt = `${sharedInstructions}

Hãy OCR ĐỌC KỸ toàn bộ chữ tiêu đề / banner / Part 1 / Part 2 / chữ phụ đề trên ảnh bìa TikTok đính kèm, kiểm tra xem đây có phải FORM REUP chuẩn (khung dọc có banner trên + khung video giữa + Part) hay NGƯỜI THẬT NÓI TRỰC TIẾP TRƯỚC CAMERA (bỏ qua luôn!), rồi đối chiếu trung thực với video YouTube gốc.`;

    const res = await callWithModelFallback((model) =>
      ai.models.generateContent({
        model,
        contents: [...buildImageParts(), prompt],
        config: {
          temperature: 0.05,
          responseMimeType: "application/json",
          responseSchema,
        },
      })
    );

    const data = JSON.parse((res.text ?? "").trim()) as DeepModelOutput;
    return normalizeModelOutput(
      data,
      "ocr_gemini",
      null,
      "Gemini Vision đã quét OCR ảnh bìa clip TikTok."
    );
  } catch (err) {
    if (extracted?.method === "audio_gemini") {
      cleanupTikTokTempDir(extracted.tempDir);
    }
    const msg = err instanceof Error ? err.message : String(err);
    return {
      verdict: "FAILED",
      method: "failed",
      score: match.matchScore,
      explanation: `Lỗi đối chiếu sâu: ${msg.slice(0, 120)}`,
    };
  }
}

/**
 * Soi sâu 2 Vòng "OCR Ảnh bìa nhanh -> Tải Audio/Video TikTok nghe trực tiếp" + Loại người thật nói trực tiếp:
 * - Bỏ ngưỡng cứng: mọi clip nghi ngờ trong Top N (ưu tiên đăng sau YouTube) đều được soi kỹ!
 * - Vòng 1 (~1.5s, song song): Gemini Vision OCR ảnh bìa TikTok đối chiếu bộ từ khóa 4 lớp + tên nhân vật + thumbnail YouTube + phụ đề Apify.
 * - Bỏ qua ngay clip người thật quay mặt nói trực tiếp trước camera (TALKING_HEAD_IGNORED).
 * - Early-Stop: Nếu Vòng 1 đã bắt dính >= 1 clip EXACT_REUP -> dừng ngay, không tải .mp4 nặng.
 * - Vòng 2 (giữ nguyên cách cũ tải audio/video TikTok bằng yt-dlp): tối đa 3 clip hàng đầu chưa rõ từ ảnh bìa sẽ được tải audio để Gemini nghe trực tiếp và phân tích lý do trùng hay không dưới từng video!
 */
export async function deepVerifyTopTikTokMatches(
  apiKey: string,
  youtube: YouTubeMetadata,
  summaryVi: string,
  matches: VerifiedTikTokMatch[],
  topN = 5,
  options?: { keywords?: KeywordLayers }
): Promise<{
  matches: VerifiedTikTokMatch[];
  overallStatus: OverallStatus;
  statusReason: string;
}> {
  const keywords = options?.keywords;

  if (matches.length === 0) {
    const hasOfficialInDesc = Boolean(youtube.officialTikTokHandle || youtube.officialTikTokUrl);
    return {
      matches: [],
      overallStatus: hasOfficialInDesc ? "OFFICIAL_TIKTOK" : "NOT_FOUND",
      statusReason: hasOfficialInDesc
        ? `Phát hiện tài khoản TikTok chính chủ (${youtube.officialTikTokHandle ?? youtube.officialTikTokUrl}) trong mô tả YouTube.`
        : "Chưa tìm thấy clip TikTok nào trùng khớp.",
    };
  }

  const ai = createClient(apiKey);
  const updated = matches.map((m) => ({ ...m }));

  // Chọn tối đa topN clip /video/ nghi ngờ nhất (bỏ qua clip cũ hơn YouTube trừ chính chủ; tối đa 2 clip / 1 kênh)
  const targetIndices: number[] = [];
  const pickedAuthors = new Map<string, number>();
  for (let i = 0; i < updated.length && targetIndices.length < topN; i++) {
    const item = updated[i];
    if (!item.url.includes("/video/")) continue;
    if (item.isPostedAfterYouTube === false && !item.isOfficialAccount) continue;
    const authorKey = item.authorHandle?.toLowerCase();
    if (authorKey && !item.isOfficialAccount) {
      const cnt = pickedAuthors.get(authorKey) ?? 0;
      if (cnt >= 2) continue;
      pickedAuthors.set(authorKey, cnt + 1);
    }
    targetIndices.push(i);
  }

  if (targetIndices.length === 0) {
    const hasOfficialInDesc = Boolean(youtube.officialTikTokHandle || youtube.officialTikTokUrl);
    return {
      matches: updated,
      overallStatus: updated.some((m) => m.isOfficialAccount) || (updated.length === 0 && hasOfficialInDesc)
        ? "OFFICIAL_TIKTOK"
        : updated.length > 0
          ? "SUSPECTED_REUP"
          : "NOT_FOUND",
      statusReason: `Tìm thấy ${updated.length} clip tham khảo (không có clip /video/ đăng sau YouTube cần tải audio).`,
    };
  }

  // Tải 1 lần thumbnail YouTube nhẹ (~10KB) để Gemini Vision đối chiếu khung hình với ảnh bìa TikTok
  const ytThumbInline = await fetchYouTubeThumbInlineData(youtube);

  const applyVerdict = (item: VerifiedTikTokMatch, dv: DeepVerifyResult) => {
    item.deepVerify = dv;
    if (dv.verdict === "TALKING_HEAD_IGNORED" || dv.isTalkingHead) {
      item.matchScore = 0;
      item.confidence = "LOW";
      item.isLikelyDirectReup = false;
    } else if (dv.verdict === "EXACT_REUP") {
      item.matchScore = Math.max(88, dv.score);
      item.confidence = "HIGH";
      if (!item.isOfficialAccount) item.isLikelyDirectReup = true;
    } else if (dv.verdict === "SCRIPT_COPY") {
      item.matchScore = Math.max(72, dv.score);
      item.confidence = "HIGH";
      if (!item.isOfficialAccount) item.isLikelyDirectReup = true;
    } else if (dv.verdict === "SAME_TOPIC_ONLY") {
      item.matchScore = Math.min(64, Math.max(40, dv.score));
      item.confidence = "MEDIUM";
      item.isLikelyDirectReup = false;
    } else if (dv.verdict === "UNRELATED") {
      item.matchScore = Math.min(30, dv.score);
      item.confidence = "LOW";
      item.isLikelyDirectReup = false;
    }
  };

  // VÒNG 1 SIÊU TỐC (~1.5s): Chạy song song toàn bộ Top N chưa được Batch OCR xác nhận EXACT_REUP trước đó
  await Promise.all(
    targetIndices.map(async (idx) => {
      const item = updated[idx];
      if (item.deepVerify?.verdict === "EXACT_REUP") return;
      const dv = await deepVerifySingleMatch(ai, youtube, summaryVi, item, {
        fastOnly: true,
        keywords,
        ytThumbInline,
      });
      applyVerdict(item, dv);
    })
  );

  // EARLY-STOP: Nếu Vòng 1 đã bắt dính >= 1 clip EXACT_REUP -> dừng ngay không tải .mp4 nặng!
  const foundExactInStage1 = targetIndices.some(
    (idx) => updated[idx].deepVerify?.verdict === "EXACT_REUP"
  );

  if (!foundExactInStage1) {
    // VÒNG 2 (GIỮ CÁCH CŨ TẢI AUDIO/VIDEO TIKTOK BẰNG YT-DLP):
    // Nếu Vòng 1 mới chỉ nhìn ảnh bìa (chưa có phụ đề & chưa bị loại người thật nói trực tiếp) -> tải audio/video tối đa 3 clip top đầu để Gemini NGHE TRỰC TIẾP lời thoại!
    const stage2Indices = targetIndices
      .filter((idx) => {
        const item = updated[idx];
        const dv = item.deepVerify;
        if (!dv) return true;
        if (dv.verdict === "EXACT_REUP" || dv.verdict === "SCRIPT_COPY") return false;
        if (dv.verdict === "TALKING_HEAD_IGNORED" || dv.isTalkingHead) return false;
        if (dv.method === "subtitle") return false; // Đã đọc phụ đề thật rồi không cần tải lại audio
        // Nếu ảnh bìa OCR không đọc ra chữ rõ ràng hoặc mới kết luận SAME_TOPIC_ONLY / FAILED / UNRELATED không có ocrText -> tải audio nghe thật!
        if (dv.verdict === "UNRELATED" && dv.ocrText && dv.ocrText.length >= 25) return false;
        return true;
      })
      .slice(0, 3);

    if (stage2Indices.length > 0) {
      await Promise.all(
        stage2Indices.map(async (idx) => {
          const item = updated[idx];
          const prevOcrText = item.deepVerify?.ocrText ?? null;
          const prevReupTpl = item.deepVerify?.reupTemplateMatched ?? false;
          const dv = await deepVerifySingleMatch(ai, youtube, summaryVi, item, {
            fastOnly: false,
            keywords,
            ytThumbInline,
          });
          if (dv.verdict !== "FAILED") {
            if (!dv.ocrText && prevOcrText) dv.ocrText = prevOcrText;
            if (!dv.reupTemplateMatched && prevReupTpl && !dv.isTalkingHead) {
              dv.reupTemplateMatched = true;
            }
            applyVerdict(item, dv);
          }
        })
      );
    }
  }

  // Bỏ qua hẳn các clip người thật quay mặt nói trực tiếp (TALKING_HEAD_IGNORED) và clip khác ngôn ngữ/sub Việt (khi YouTube tiếng Anh)
  const ytIsViFinal = isYouTubeVietnameseVideo(youtube);
  let rejectedTalkingHeadCount = 0;
  let rejectedForeignLangCount = 0;
  const finalMatches: VerifiedTikTokMatch[] = [];
  for (const m of updated) {
    if (m.deepVerify?.verdict === "TALKING_HEAD_IGNORED" || m.deepVerify?.isTalkingHead) {
      rejectedTalkingHeadCount++;
      continue;
    }
    if (
      !ytIsViFinal &&
      !m.isOfficialAccount &&
      (hasVietnameseOrForeignSubText(m.title) ||
        hasVietnameseOrForeignSubText(m.deepVerify?.ocrText) ||
        (m.deepVerify?.verdict === "UNRELATED" && m.deepVerify.score === 0 && /khác ngôn ngữ|sub Việt/i.test(m.deepVerify.explanation)))
    ) {
      rejectedForeignLangCount++;
      continue;
    }
    // Hạ nhãn REUP TRỰC TIẾP ảo cho clip ngoài Top N chưa được soi sâu
    if (!m.deepVerify && m.isLikelyDirectReup && m.isPostedAfterYouTube !== true) {
      m.isLikelyDirectReup = false;
      m.matchScore = Math.min(m.matchScore, 65);
      m.confidence = "MEDIUM";
    }
    finalMatches.push(m);
  }

  // Sắp xếp rõ ràng: Chính chủ -> EXACT_REUP -> SCRIPT_COPY -> Nghi reup -> SAME_TOPIC_ONLY -> Chưa soi -> UNRELATED xuống cuối
  const rankVerdict = (m: VerifiedTikTokMatch): number => {
    if (m.isOfficialAccount) return 7;
    if (m.deepVerify?.verdict === "EXACT_REUP") return 6;
    if (m.deepVerify?.verdict === "SCRIPT_COPY") return 5;
    if (m.isLikelyDirectReup) return 4;
    if (m.deepVerify?.verdict === "SAME_TOPIC_ONLY") return 3;
    if (m.deepVerify?.verdict === "UNRELATED") return 0;
    return 2;
  };

  finalMatches.sort((a, b) => {
    const pa = rankVerdict(a);
    const pb = rankVerdict(b);
    if (pa !== pb) return pb - pa;
    return b.matchScore - a.matchScore;
  });

  const hasOfficialMatch = finalMatches.some(
    (m) => m.isOfficialAccount && m.deepVerify?.verdict !== "UNRELATED"
  );
  const hasOfficialInDesc = Boolean(youtube.officialTikTokHandle || youtube.officialTikTokUrl);
  const exactReups = finalMatches.filter((m) => m.deepVerify?.verdict === "EXACT_REUP").length;
  const scriptCopies = finalMatches.filter((m) => m.deepVerify?.verdict === "SCRIPT_COPY").length;
  const nonUnrelated = finalMatches.filter((m) => m.deepVerify?.verdict !== "UNRELATED");
  const skipNotes: string[] = [];
  if (rejectedTalkingHeadCount > 0) skipNotes.push(`bỏ qua ${rejectedTalkingHeadCount} clip người thật nói trực tiếp`);
  if (rejectedForeignLangCount > 0) skipNotes.push(`loại ${rejectedForeignLangCount} clip sub Việt/khác ngôn ngữ`);
  const talkingNote = skipNotes.length > 0 ? ` (${skipNotes.join(", ")})` : "";

  let overallStatus: OverallStatus;
  let statusReason: string;

  if (hasOfficialMatch) {
    overallStatus = "OFFICIAL_TIKTOK";
    statusReason = `Kênh chính chủ đã có TikTok — đã soi OCR & Audio Top ${targetIndices.length} clip (khớp cao nhất ${finalMatches[0].matchScore}%)${talkingNote}.`;
  } else if (exactReups > 0 || scriptCopies > 0) {
    overallStatus = "SUSPECTED_REUP";
    const parts: string[] = [];
    if (exactReups > 0) parts.push(`${exactReups} clip REUP CHUẨN / CẮT PART`);
    if (scriptCopies > 0) parts.push(`${scriptCopies} clip XÀO LẠI KỊCH BẢN`);
    statusReason = `ĐÃ XÁC MINH OCR & AUDIO (Top ${targetIndices.length}): Phát hiện ${parts.join(" và ")} — mức khớp cao nhất ${finalMatches[0].matchScore}%${talkingNote}!`;
  } else if (nonUnrelated.length > 0) {
    overallStatus = "SUSPECTED_REUP";
    statusReason = `Đã soi OCR & Audio Top ${targetIndices.length} clip: chưa thấy cắt nguyên bản, nhưng có ${nonUnrelated.length} clip liên quan cùng chủ đề (cao nhất ${nonUnrelated[0].matchScore}%) — xem lý do phân tích chi tiết dưới từng video${talkingNote}.`;
  } else if (hasOfficialInDesc) {
    overallStatus = "OFFICIAL_TIKTOK";
    statusReason = `Phát hiện TikTok chính chủ (${youtube.officialTikTokHandle ?? youtube.officialTikTokUrl}) trong mô tả; Top ${targetIndices.length} clip đã soi OCR & Audio đều khác nội dung${talkingNote}.`;
  } else {
    overallStatus = "NOT_FOUND";
    statusReason = `Đã soi OCR & Audio Top ${targetIndices.length} clip nghi ngờ nhất — đều KHÁC nội dung với video YouTube gốc${talkingNote}.`;
  }

  return {
    matches: finalMatches,
    overallStatus,
    statusReason,
  };
}
