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

export const MIN_RECOGNITION_SCORE = 60;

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

export async function analyzeYouTubeVideo(
  apiKey: string,
  youtube: YouTubeMetadata
): Promise<GeminiAnalysisResult> {
  const ai = createClient(apiKey);

  const prompt = `Bạn là chuyên gia nghiên cứu nội dung YouTube & TikTok (reup/cắt Part) và chính sách kiểm duyệt TikTok.
Hãy phân tích video YouTube sau và trả về JSON đúng schema:

[THÔNG TIN VIDEO YOUTUBE]
- Tiêu đề gốc: ${youtube.title}
- Kênh: ${youtube.channel}
- Ngày đăng: ${youtube.uploadDate ?? "Không rõ"} ${youtube.isNewerThan48h ? "(VIDEO MỚI DƯỚI 48 GIỜ)" : ""}
- Lượt xem: ${youtube.viewCount}
- TikTok chính chủ trong mô tả: ${youtube.officialTikTokHandle ?? youtube.officialTikTokUrl ?? "Không tìm thấy"}
- Tags: ${youtube.tags.slice(0, 10).join(", ") || "Không có"}
- Mô tả (trích): ${youtube.description.slice(0, 900) || "Không có"}
- Hook 15 giây đầu: ${youtube.hook15s || "(Không có transcript)"}
- Transcript 60 giây đầu: ${youtube.intro60s || "(Không có transcript)"}
- Trích đoạn nội dung chính: ${youtube.summaryExcerpt || "(Không có transcript - phân tích từ tiêu đề & mô tả)"}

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

export async function verifyTikTokMatches(
  apiKey: string,
  youtube: YouTubeMetadata,
  summaryVi: string,
  candidates: RawTikTokCandidate[],
  characters: string[] = []
): Promise<{
  matches: VerifiedTikTokMatch[];
  overallStatus: OverallStatus;
  statusReason: string;
  skippedBelowThresholdCount: number;
}> {
  // Tiết kiệm 100% token: không có ứng viên TikTok nào thì bỏ qua Call #2
  if (candidates.length === 0) {
    if (youtube.officialTikTokHandle || youtube.officialTikTokUrl) {
      return {
        matches: [],
        overallStatus: "OFFICIAL_TIKTOK",
        statusReason: `Phát hiện tài khoản TikTok chính chủ (${youtube.officialTikTokHandle ?? youtube.officialTikTokUrl}) trong mô tả YouTube, chưa thấy clip cắt trùng khớp.`,
        skippedBelowThresholdCount: 0,
      };
    }
    return {
      matches: [],
      overallStatus: "NOT_FOUND",
      statusReason: "Chưa tìm thấy clip TikTok nào trùng khớp qua bộ từ khóa 4 lớp.",
      skippedBelowThresholdCount: 0,
    };
  }

  const ai = createClient(apiKey);

  const candidatesPayload = candidates.map((c, idx) => ({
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
    searchRank: c.searchRank ?? null,
    hasCoverImage: Boolean(c.coverUrl),
    isHashtagOnlyCaption: isHashtagOnlyOrMinimalCaption(c.title),
  }));

  const prompt = `Bạn là bộ lọc CHỐNG ẢO GIÁC & PHÁT HIỆN REUP KHẮT KHE giữa YouTube và TikTok.
NGUYÊN TẮC TỐI THƯỢNG — THÀ TRẢ VỀ 0 KẾT QUẢ CÒN HƠN BỊA ĐẶT / KÉO ĐIỂM CHO ĐÔNG:
- Mọi clip có điểm nhận diện DƯỚI ${MIN_RECOGNITION_SCORE}% sẽ BỊ BỎ QUA HOÀN TOÀN (không đưa sang bước OCR/Audio để tiết kiệm token).
- KHÔNG BAO GIỜ tự đoán mò, KHÔNG BAO GIỜ chấm >= ${MIN_RECOGNITION_SCORE}% chỉ vì trùng 1 từ chung chung (VD: cùng có chữ "Dragon Ball", "Anime", "China", "dating", "story", "fyp" mà khác hẳn nội dung/tình huống cụ thể!).
- Nếu ứng viên là vlog/reaction/người thật tự quay kể chuyện cá nhân (nhìn qua caption/tên kênh) -> chấm < 30% để loại ngay!

[VIDEO YOUTUBE GỐC]
- Tiêu đề: ${youtube.title}
- Kênh: ${youtube.channel}
- Nhân vật / Thực thể cốt lõi: ${characters.length > 0 ? characters.join(", ") : "(trích từ tiêu đề)"}
- Ngày đăng YouTube: ${youtube.uploadDate ?? "Không rõ"}
- Tóm tắt nội dung: ${summaryVi}
- Hook 15s đầu: ${youtube.hook15s || "Không có"}
- Trích đoạn nội dung chính: ${youtube.summaryExcerpt.slice(0, 800) || "Không có"}
- TikTok chính chủ trong mô tả: ${youtube.officialTikTokHandle ?? "Không có"}

[DANH SÁCH KẾT QUẢ TIKTOK TÌM ĐƯỢC]
${JSON.stringify(candidatesPayload)}

[THANG ĐIỂM KHẮT KHE — CHỈ CHẤM >= ${MIN_RECOGNITION_SCORE}% KHI CÓ BẰNG CHỨNG CỤ THỂ]
1. 80–98% (HIGH, isLikelyDirectReup = true):
   - Caption/snippet khớp RÕ RÀNG tiêu đề gốc, câu Hook, tình huống đặc thù, hoặc cặp nhân vật + sự kiện cụ thể của video YouTube (đặc biệt kèm Part 1/Part 2/Pt 1) VÀ đăng SAU YouTube (isPostedAfterYouTube !== false).
   - Hoặc là tài khoản TikTok chính chủ (isOfficialAccount = true).
2. 60–79% (MEDIUM/HIGH — ĐỦ ĐIỀU KIỆN ĐƯA VÀO SOI OCR ẢNH BÌA):
   - Có dấu hiệu khớp ĐÚNG câu chuyện/tình huống/nhân vật cụ thể của video YouTube (VD: nêu đúng sự kiện/nhân vật hiếm trong video, hoặc caption chỉ toàn hashtag NHƯNG các hashtag đó khớp ĐÚNG cặp nhân vật/sự kiện cụ thể của video + có ảnh bìa hasCoverImage === true + đăng sau YouTube).
   - KHÔNG chấm >= 60% cho clip caption toàn hashtag chung chung như "#fyp #anime #viral" mà không dính đúng nhân vật/sự kiện cụ thể!
3. 0–59% (LOW — BỎ QUA KHỎI CHECK ĐỂ TIẾT KIỆM TOKEN):
   - Clip đăng TRƯỚC ngày đăng YouTube (isPostedAfterYouTube === false) và không phải kênh chính chủ -> KHÔNG THỂ là reup của video này -> BẮT BUỘC chấm <= 45% (isLikelyDirectReup = false)!
   - Clip chỉ cùng chủ đề/fandom rộng (VD: video YouTube là "Frieza vs 20 Saiyans — Gohan thuyết phục Frieza" nhưng TikTok chỉ là edit đánh nhau ngẫu nhiên của Goku/Frieza) -> chấm 15–45%!
   - Clip khác nội dung, spam hashtag, không có bằng chứng cụ thể -> chấm 0–35%!
4. Mỗi ứng viên trả về:
   - index, matchScore (0-100), confidence ("HIGH"|"MEDIUM"|"LOW"), isOfficialAccount (boolean), isLikelyDirectReup (boolean), reason (1 câu ngắn tiếng Việt nêu đúng bằng chứng thật có trong caption/snippet, KHÔNG tự bịa chi tiết không tồn tại).`;

  const response = await callWithModelFallback((model) =>
    ai.models.generateContent({
      model,
      contents: prompt,
      config: {
        temperature: 0.05,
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
  let skippedBelowThresholdCount = 0;

  for (const ev of parsed.evaluations ?? []) {
    const src = candidates[ev.index];
    if (!src) continue;
    let score = Math.max(0, Math.min(100, Math.round(ev.matchScore)));

    const isOfficial =
      Boolean(ev.isOfficialAccount) ||
      Boolean(officialLower && src.authorHandle?.toLowerCase() === officialLower);

    // Clip đăng TRƯỚC YouTube (và không phải chính chủ) KHÔNG THỂ là reup -> chặn dưới 60% để loại ngay!
    if (src.isPostedAfterYouTube === false && !isOfficial) {
      score = Math.min(score, 45);
    }

    // Nếu không rõ ngày đăng YouTube mà clip đã cũ > 90 ngày -> không gán reup trực tiếp ảo
    if (
      src.isPostedAfterYouTube === undefined &&
      !isOfficial &&
      isOlderThanDays(src.createTimeISO, 90) &&
      score < 88
    ) {
      score = Math.min(score, 55);
    }

    // NHIỆM VỤ 1: Ngưỡng cứng 60% — dưới 60% BỎ QUA HOÀN TOÀN (không check sâu, tiết kiệm token, không bơm kết quả rác!)
    if (score < MIN_RECOGNITION_SCORE && !isOfficial) {
      skippedBelowThresholdCount++;
      continue;
    }

    const isLikelyDirectReup =
      Boolean(ev.isLikelyDirectReup) &&
      score >= 75 &&
      src.isPostedAfterYouTube !== false &&
      !isOfficial;

    const confidence: MatchConfidence = score >= 75 ? "HIGH" : "MEDIUM";

    kept.push({
      url: src.url,
      title: src.title,
      snippet: src.snippet,
      authorHandle: src.authorHandle,
      authorNickName: src.authorNickName ?? null,
      matchScore: score,
      confidence,
      reason: ev.reason?.trim() || "Có dấu hiệu trùng khớp nội dung cụ thể.",
      isOfficialAccount: isOfficial,
      isLikelyDirectReup,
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

  // Luôn đưa Chính chủ & Reup trực tiếp có điểm cao nhất lên đầu
  kept.sort((a, b) => {
    const aPrio = a.isOfficialAccount ? 4 : a.isLikelyDirectReup ? 3 : 1;
    const bPrio = b.isOfficialAccount ? 4 : b.isLikelyDirectReup ? 3 : 1;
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
    statusReason = `Kênh chính chủ đã có TikTok và tìm thấy ${kept.length} clip đạt ngưỡng ≥${MIN_RECOGNITION_SCORE}% (cao nhất ${kept[0].matchScore}%).`;
  } else if (kept.length > 0) {
    overallStatus = "SUSPECTED_REUP";
    statusReason =
      directReupCount > 0
        ? `Phát hiện ${directReupCount} clip nghi REUP TRỰC TIẾP và ${kept.length - directReupCount} clip nghi ngờ đạt ≥${MIN_RECOGNITION_SCORE}% (đã bỏ qua ${skippedBelowThresholdCount} clip <${MIN_RECOGNITION_SCORE}% để tiết kiệm token).`
        : `Tìm thấy ${kept.length} clip đạt ngưỡng ≥${MIN_RECOGNITION_SCORE}% (cao nhất ${kept[0].matchScore}%, đã lọc bỏ ${skippedBelowThresholdCount} clip <${MIN_RECOGNITION_SCORE}%).`;
    if (hasOfficialInDesc) {
      statusReason += ` Lưu ý: mô tả YouTube cũng có link TikTok chính chủ (${youtube.officialTikTokHandle ?? "có link"}).`;
    }
  } else if (hasOfficialInDesc) {
    overallStatus = "OFFICIAL_TIKTOK";
    statusReason = `Phát hiện TikTok chính chủ (${youtube.officialTikTokHandle ?? youtube.officialTikTokUrl}) trong mô tả YouTube; toàn bộ ${candidates.length} kết quả quét được đều <${MIN_RECOGNITION_SCORE}% nên đã bỏ qua kiểm tra sâu (tiết kiệm token).`;
  } else {
    overallStatus = "NOT_FOUND";
    statusReason = `Đã quét ${candidates.length} kết quả TikTok nhưng 100% đều dưới ngưỡng nhận diện ${MIN_RECOGNITION_SCORE}% — bỏ qua bước OCR/Audio để tiết kiệm token (chưa thấy clip reup thật).`;
  }

  return {
    matches: kept,
    overallStatus,
    statusReason,
    skippedBelowThresholdCount,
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
    characters?: string[];
    ytThumbInline?: { mimeType: string; data: string } | null;
  }
): Promise<DeepVerifyResult> {
  const fastOnly = Boolean(options?.fastOnly);
  const characters = options?.characters ?? [];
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
  if (!apifySubtitle && (!fastOnly || !coverInline)) {
    if (!fastOnly) {
      extracted = await extractTikTokContent(match.url);
    }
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

  const sharedInstructions = `Bạn là chuyên gia pháp y hình ảnh & nội dung (Content Forensics + OCR) đối chiếu 1-1 giữa video YouTube gốc và 1 clip TikTok.
NGUYÊN TẮC CHỐNG ẢO GIÁC BẮT BUỘC:
- CHỈ kết luận dựa trên bằng chứng THỰC SỰ đọc được / nghe được / nhìn thấy trên ảnh bìa hoặc phụ đề/audio đính kèm.
- TUYỆT ĐỐI KHÔNG tự bịa chữ OCR hay lời thoại không có thật! Nếu không thấy chữ hoặc không chắc chắn -> để ocrText = "" và chấm điểm thấp (< 50).

[VIDEO YOUTUBE GỐC]
- Tiêu đề: ${youtube.title}
- Kênh: ${youtube.channel}
- Nhân vật / Thực thể chính: ${characters.length > 0 ? characters.join(", ") : "(theo tiêu đề)"}
- Ngày đăng YouTube: ${youtube.uploadDate ?? "Không rõ"}
- Tóm tắt: ${summaryVi}
- Transcript YouTube gốc:
"""
${ytScript || "(Video YouTube không có transcript — đối chiếu theo tiêu đề, nhân vật, tóm tắt, thumbnail YouTube và chữ OCR in trên ảnh bìa TikTok)"}
"""

[THÔNG TIN CLIP TIKTOK ĐANG SOI]
- Tài khoản: ${match.authorNickName ? `${match.authorNickName} (${match.authorHandle ?? ""})` : match.authorHandle ?? "Không rõ"}
- Ngày đăng TikTok: ${match.createTimeISO?.slice(0, 10) ?? "Không rõ"}
- Caption TikTok: ${(extracted && "caption" in extracted ? extracted.caption : "") || match.title}

[QUY TẮC 1 — LOẠI NGAY NGƯỜI THẬT NÓI TRỰC TIẾP TRƯỚC CAMERA (isTalkingHead = true)]
- Hãy nhìn kỹ ảnh bìa / khung hình clip TikTok:
  + Nếu nhân vật chính trong clip là NGƯỜI THẬT đang quay mặt trực tiếp vào ống kính để nói chuyện / bình luận / vlog / reaction / ngồi nói trước micro hoặc màn hình xanh tự kể chuyện -> BẮT BUỘC đặt isTalkingHead = true, verdict = "TALKING_HEAD_IGNORED", score = 0!
  + Lưu ý phân biệt: nếu đó là cảnh quay/ảnh người bên TRONG khung video ngang 4:3 hoặc 16:9 của video YouTube gốc bị cắt dán vào giữa form reup dọc 9:16 (có viền trên-dưới + banner tiêu đề + chữ Part) thì KHÔNG phải talking-head tự quay (isTalkingHead = false).

[QUY TẮC 2 — NHẬN DIỆN FORM REUP CƠ BẢN BẰNG OCR (reupTemplateMatched = true)]
- Form Reup chuẩn trên TikTok có các dấu hiệu hình ảnh đặc trưng:
  1. Khung dọc 9:16 có nền trên & dưới (nền đen, nền caro/họa tiết, nền màu hoặc nền blur).
  2. Khung chữ nhật ngang (16:9 hoặc 4:3) nằm ở giữa chứa ảnh/video cắt từ YouTube gốc (bài báo, anime, phim, cảnh gốc, có thể kèm nút/chữ "START" hoặc phụ đề karaoke).
  3. Tiêu đề / banner chữ to in ở phần trên (VD: hộp trắng bo góc hoặc chữ nổi viền đậm ghi tiêu đề giống/gần giống YouTube).
  4. Thường có nhãn "part 1", "part 2", "part 11", "pt 1"... in ở phần dưới hoặc trên.
- Hãy đọc CHÍNH XÁC toàn bộ chữ in trên ảnh bìa TikTok ghi vào ocrText (nguyên văn, không tự thêm bớt).

[PHÂN LOẠI BẮT BUỘC — verdict]
- "TALKING_HEAD_IGNORED" (score = 0, isTalkingHead = true): Có người thật đang quay mặt nói trực tiếp trước camera (vlog, commentary, reaction trực tiếp) -> BỎ QUA LUÔN!
- "EXACT_REUP" (score 85-100): Bằng chứng RÕ RÀNG cắt/reup từ video YouTube gốc — lời thoại trùng trực tiếp HOẶC chữ OCR trên ảnh bìa khớp sát tiêu đề/nhân vật/sự kiện của video YouTube (đặc biệt đúng form reup có banner trên + khung video giữa + Part X).
- "SCRIPT_COPY" (score 68-84): Không cắt video gốc nhưng sao chép sát kịch bản/lập luận chi tiết từ video YouTube gốc (và KHÔNG phải người thật nói trực tiếp trước camera).
- "SAME_TOPIC_ONLY" (score 30-55): Chỉ cùng chủ đề/fandom rộng, KHÔNG có bằng chứng reup trực tiếp từ video YouTube này -> sẽ bị lọc bỏ vì < ${MIN_RECOGNITION_SCORE}%.
- "UNRELATED" (score 0-25): Hoàn toàn khác nội dung hoặc không khớp tiêu đề/nhân vật.

Trả về JSON gồm:
- verdict: "EXACT_REUP" | "SCRIPT_COPY" | "SAME_TOPIC_ONLY" | "TALKING_HEAD_IGNORED" | "UNRELATED"
- score: số nguyên 0-100 (nếu TALKING_HEAD_IGNORED thì bắt buộc = 0)
- isTalkingHead: boolean
- reupTemplateMatched: boolean
- ocrText: nguyên văn chữ đọc được trên ảnh bìa TikTok (tối đa 180 ký tự; nếu không có ảnh bìa hoặc không có chữ thì để "")
- matchedQuote: trích dẫn 1 câu thoại hoặc dòng chữ OCR khớp thật sự với YouTube (tối đa 160 ký tự, không khớp để "")
- tikTokExcerpt: tóm tắt 1 câu ngắn nội dung thực tế nhìn/nghe được trong clip TikTok (tối đa 160 ký tự)
- explanation: 1-2 câu tiếng Việt kết luận trung thực, rõ ràng.`;

  const responseSchema = {
    type: Type.OBJECT,
    properties: {
      verdict: {
        type: Type.STRING,
        enum: ["EXACT_REUP", "SCRIPT_COPY", "SAME_TOPIC_ONLY", "TALKING_HEAD_IGNORED", "UNRELATED"],
      },
      score: { type: Type.INTEGER },
      isTalkingHead: { type: Type.BOOLEAN },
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
    reupTemplateMatched: boolean;
    ocrText?: string;
    matchedQuote?: string;
    tikTokExcerpt?: string;
    explanation: string;
  };

  const normalizeModelOutput = (
    data: DeepModelOutput,
    method: DeepVerifyResult["method"],
    fallbackExcerpt: string | null,
    fallbackExplanation: string
  ): DeepVerifyResult => {
    const isTalkingHead = Boolean(data.isTalkingHead) || data.verdict === "TALKING_HEAD_IGNORED";
    const verdict: DeepVerifyVerdict = isTalkingHead ? "TALKING_HEAD_IGNORED" : data.verdict;
    const rawScore = Math.max(0, Math.min(100, Math.round(data.score)));
    const score = isTalkingHead ? 0 : rawScore;
    return {
      verdict,
      method,
      score,
      isTalkingHead,
      reupTemplateMatched: isTalkingHead ? false : Boolean(data.reupTemplateMatched),
      ocrText: data.ocrText?.trim() || null,
      matchedQuote: isTalkingHead ? null : data.matchedQuote?.trim() || null,
      tikTokExcerpt: data.tikTokExcerpt?.trim() || fallbackExcerpt,
      explanation: data.explanation?.trim() || fallbackExplanation,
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
 * Soi sâu 2 Vòng với ngưỡng cứng >= 60% (tiết kiệm token) + OCR Form Reup + Loại người thật nói trực tiếp:
 * - Bỏ qua toàn bộ clip < 60% hoặc cũ hơn YouTube (không tốn 1 token OCR/Audio nào!).
 * - Vòng 1 siêu tốc (~1.5s, song song): Gemini Vision OCR ảnh bìa TikTok (so sánh kèm thumbnail YouTube) + phụ đề Apify.
 * - Loại thẳng tay mọi clip người thật nói trực tiếp (TALKING_HEAD_IGNORED), UNRELATED, hoặc tụt xuống < 60% sau OCR!
 * - Early-Stop: Nếu Vòng 1 đã bắt dính >= 1 clip EXACT_REUP -> dừng ngay không tải .mp4 nặng.
 */
export async function deepVerifyTopTikTokMatches(
  apiKey: string,
  youtube: YouTubeMetadata,
  summaryVi: string,
  matches: VerifiedTikTokMatch[],
  topN = 5,
  options?: { characters?: string[]; priorSkippedBelow60?: number }
): Promise<{
  matches: VerifiedTikTokMatch[];
  overallStatus: OverallStatus;
  statusReason: string;
}> {
  const characters = options?.characters ?? [];
  const priorSkipped = options?.priorSkippedBelow60 ?? 0;

  if (matches.length === 0) {
    const hasOfficialInDesc = Boolean(youtube.officialTikTokHandle || youtube.officialTikTokUrl);
    return {
      matches: [],
      overallStatus: hasOfficialInDesc ? "OFFICIAL_TIKTOK" : "NOT_FOUND",
      statusReason: hasOfficialInDesc
        ? `Phát hiện tài khoản TikTok chính chủ (${youtube.officialTikTokHandle ?? youtube.officialTikTokUrl}) trong mô tả YouTube.`
        : "Chưa tìm thấy clip TikTok nào đạt ngưỡng nhận diện ≥60%.",
    };
  }

  const ai = createClient(apiKey);
  const updated = matches.map((m) => ({ ...m }));

  // CHỈ chọn các clip /video/ đạt ngưỡng nhận diện >= 60% (và không cũ hơn YouTube trừ chính chủ)
  const targetIndices: number[] = [];
  const pickedAuthors = new Map<string, number>();
  for (let i = 0; i < updated.length && targetIndices.length < topN; i++) {
    const item = updated[i];
    if (!item.url.includes("/video/")) continue;
    if (item.matchScore < MIN_RECOGNITION_SCORE && !item.isOfficialAccount) continue;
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
    const keptClean = updated.filter((m) => m.matchScore >= MIN_RECOGNITION_SCORE || m.isOfficialAccount);
    const hasOfficialInDesc = Boolean(youtube.officialTikTokHandle || youtube.officialTikTokUrl);
    return {
      matches: keptClean,
      overallStatus: keptClean.some((m) => m.isOfficialAccount) || (keptClean.length === 0 && hasOfficialInDesc)
        ? "OFFICIAL_TIKTOK"
        : keptClean.length > 0
          ? "SUSPECTED_REUP"
          : "NOT_FOUND",
      statusReason:
        keptClean.length > 0
          ? `Tìm thấy ${keptClean.length} kết quả đạt ≥${MIN_RECOGNITION_SCORE}% (không có clip /video/ mới cần soi sâu).`
          : `Tất cả kết quả đều dưới ${MIN_RECOGNITION_SCORE}% — đã bỏ qua soi sâu OCR/Audio để tiết kiệm token.`,
    };
  }

  // Tải 1 lần thumbnail YouTube nhẹ (~10KB) để Gemini Vision so sánh trực tiếp khung hình với ảnh bìa TikTok
  const ytThumbInline = await fetchYouTubeThumbInlineData(youtube);

  const applyVerdict = (item: VerifiedTikTokMatch, dv: DeepVerifyResult) => {
    item.deepVerify = dv;
    if (dv.verdict === "TALKING_HEAD_IGNORED" || dv.isTalkingHead) {
      item.matchScore = 0;
      item.confidence = "LOW";
      item.isLikelyDirectReup = false;
    } else if (dv.verdict === "EXACT_REUP") {
      item.matchScore = Math.max(85, dv.score);
      item.confidence = "HIGH";
      if (!item.isOfficialAccount) item.isLikelyDirectReup = true;
    } else if (dv.verdict === "SCRIPT_COPY") {
      item.matchScore = Math.max(68, dv.score);
      item.confidence = item.matchScore >= 75 ? "HIGH" : "MEDIUM";
      if (!item.isOfficialAccount) item.isLikelyDirectReup = true;
    } else if (dv.verdict === "SAME_TOPIC_ONLY") {
      item.matchScore = Math.min(55, dv.score);
      item.confidence = "LOW";
      item.isLikelyDirectReup = false;
    } else if (dv.verdict === "UNRELATED") {
      item.matchScore = Math.min(25, dv.score);
      item.confidence = "LOW";
      item.isLikelyDirectReup = false;
    }
  };

  // VÒNG 1 SIÊU TỐC (~1.5s): Chạy song song OCR ảnh bìa + phụ đề Apify (chỉ cho clip >= 60%)
  const priorScores = new Map<number, number>();
  await Promise.all(
    targetIndices.map(async (idx) => {
      const item = updated[idx];
      priorScores.set(idx, item.matchScore);
      const dv = await deepVerifySingleMatch(ai, youtube, summaryVi, item, {
        fastOnly: true,
        characters,
        ytThumbInline,
      });
      applyVerdict(item, dv);
    })
  );

  // EARLY-STOP: Nếu Vòng 1 đã bắt dính >= 1 clip EXACT_REUP -> dừng ngay, không tải .mp4 nặng!
  const foundExactInStage1 = targetIndices.some(
    (idx) => updated[idx].deepVerify?.verdict === "EXACT_REUP"
  );

  if (!foundExactInStage1) {
    // VÒNG 2 (Tối đa 2 clip nghi ngờ cao >= 70% mà Vòng 1 bị FAILED / chưa có phụ đề lẫn ảnh bìa rõ)
    const stage2Indices = targetIndices
      .filter((idx) => {
        const item = updated[idx];
        const v = item.deepVerify?.verdict;
        if (
          v === "EXACT_REUP" ||
          v === "SCRIPT_COPY" ||
          v === "UNRELATED" ||
          v === "TALKING_HEAD_IGNORED" ||
          v === "SAME_TOPIC_ONLY"
        ) {
          return false;
        }
        if (item.deepVerify?.method === "subtitle") return false;
        const prior = priorScores.get(idx) ?? 0;
        return v === "FAILED" && prior >= 70;
      })
      .slice(0, 2);

    if (stage2Indices.length > 0) {
      await Promise.all(
        stage2Indices.map(async (idx) => {
          const item = updated[idx];
          const dv = await deepVerifySingleMatch(ai, youtube, summaryVi, item, {
            fastOnly: false,
            characters,
            ytThumbInline,
          });
          if (dv.verdict !== "FAILED") {
            applyVerdict(item, dv);
          }
        })
      );
    }
  }

  // LỌC CHẶT SAU SOI SÂU (Chống kết quả ảo / rác):
  // - Loại bỏ 100% clip người thật nói trực tiếp (TALKING_HEAD_IGNORED)
  // - Loại bỏ 100% clip UNRELATED / SAME_TOPIC_ONLY / mọi clip có điểm cuối < 60%
  // - Clip nằm ngoài Top N chưa được soi sâu mà caption toàn hashtag hoặc < 70% cũng loại để không bơm rác!
  let rejectedTalkingHeadCount = 0;
  let rejectedLowOrUnrelatedCount = 0;
  const finalMatches: VerifiedTikTokMatch[] = [];

  for (const m of updated) {
    if (m.deepVerify?.verdict === "TALKING_HEAD_IGNORED" || m.deepVerify?.isTalkingHead) {
      rejectedTalkingHeadCount++;
      continue;
    }
    if (m.deepVerify?.verdict === "UNRELATED" || m.deepVerify?.verdict === "SAME_TOPIC_ONLY") {
      rejectedLowOrUnrelatedCount++;
      continue;
    }
    if (!m.isOfficialAccount && m.matchScore < MIN_RECOGNITION_SCORE) {
      rejectedLowOrUnrelatedCount++;
      continue;
    }
    // Clip chưa soi sâu (sau Top N) mà caption mơ hồ toàn hashtag hoặc điểm dưới 70% -> bỏ luôn, không lòe số lượng!
    if (!m.deepVerify && !m.isOfficialAccount && (isHashtagOnlyOrMinimalCaption(m.title) || m.matchScore < 70)) {
      rejectedLowOrUnrelatedCount++;
      continue;
    }
    // Clip soi sâu bị FAILED mà caption gốc toàn hashtag (không có bằng chứng chữ) -> bỏ luôn!
    if (m.deepVerify?.verdict === "FAILED" && !m.isOfficialAccount && isHashtagOnlyOrMinimalCaption(m.title)) {
      rejectedLowOrUnrelatedCount++;
      continue;
    }
    finalMatches.push(m);
  }

  // Sắp xếp lại: Chính chủ -> EXACT_REUP -> SCRIPT_COPY -> Còn lại >= 60%
  const rankVerdict = (m: VerifiedTikTokMatch): number => {
    if (m.isOfficialAccount) return 6;
    if (m.deepVerify?.verdict === "EXACT_REUP") return 5;
    if (m.deepVerify?.verdict === "SCRIPT_COPY") return 4;
    if (m.isLikelyDirectReup) return 3;
    return 2;
  };

  finalMatches.sort((a, b) => {
    const pa = rankVerdict(a);
    const pb = rankVerdict(b);
    if (pa !== pb) return pb - pa;
    return b.matchScore - a.matchScore;
  });

  const hasOfficialMatch = finalMatches.some((m) => m.isOfficialAccount);
  const hasOfficialInDesc = Boolean(youtube.officialTikTokHandle || youtube.officialTikTokUrl);
  const exactReups = finalMatches.filter((m) => m.deepVerify?.verdict === "EXACT_REUP").length;
  const scriptCopies = finalMatches.filter((m) => m.deepVerify?.verdict === "SCRIPT_COPY").length;

  const filterNotes: string[] = [];
  const totalBelow60 = priorSkipped + rejectedLowOrUnrelatedCount;
  if (totalBelow60 > 0) filterNotes.push(`loại ${totalBelow60} clip <${MIN_RECOGNITION_SCORE}%/khác nội dung`);
  if (rejectedTalkingHeadCount > 0) filterNotes.push(`bỏ qua ${rejectedTalkingHeadCount} clip người thật nói trực tiếp`);
  const filterSuffix = filterNotes.length > 0 ? ` (${filterNotes.join(", ")}).` : ".";

  let overallStatus: OverallStatus;
  let statusReason: string;

  if (hasOfficialMatch) {
    overallStatus = "OFFICIAL_TIKTOK";
    statusReason = `Kênh chính chủ đã có TikTok — giữ ${finalMatches.length} clip xác minh ≥${MIN_RECOGNITION_SCORE}% (cao nhất ${finalMatches[0].matchScore}%)${filterSuffix}`;
  } else if (exactReups > 0 || scriptCopies > 0) {
    overallStatus = "SUSPECTED_REUP";
    const parts: string[] = [];
    if (exactReups > 0) parts.push(`${exactReups} clip REUP CHUẨN / CẮT PART`);
    if (scriptCopies > 0) parts.push(`${scriptCopies} clip XÀO LẠI KỊCH BẢN`);
    statusReason = `ĐÃ XÁC MINH OCR/AUDIO (Top ${targetIndices.length}): Phát hiện ${parts.join(" và ")} — khớp cao nhất ${finalMatches[0].matchScore}%${filterSuffix}`;
  } else if (finalMatches.length > 0) {
    overallStatus = "SUSPECTED_REUP";
    statusReason = `Giữ ${finalMatches.length} clip đạt ngưỡng ≥${MIN_RECOGNITION_SCORE}% (cao nhất ${finalMatches[0].matchScore}%)${filterSuffix}`;
  } else if (hasOfficialInDesc) {
    overallStatus = "OFFICIAL_TIKTOK";
    statusReason = `Phát hiện TikTok chính chủ (${youtube.officialTikTokHandle ?? youtube.officialTikTokUrl}) trong mô tả; sau khi soi OCR Top ${targetIndices.length} không có clip reup thật nào đạt ≥${MIN_RECOGNITION_SCORE}%${filterSuffix}`;
  } else {
    overallStatus = "NOT_FOUND";
    statusReason = `Đã soi OCR/Audio Top ${targetIndices.length} clip nghi ngờ nhất — KHÔNG có clip reup thật nào đạt ≥${MIN_RECOGNITION_SCORE}%${filterSuffix}`;
  }

  return {
    matches: finalMatches,
    overallStatus,
    statusReason,
  };
}
