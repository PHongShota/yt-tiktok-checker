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
        msg.includes("UNAVAILABLE");
      if (!isRetryable || attempt === maxRetries) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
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
      const isModelNotFound =
        msg.includes("404") ||
        msg.includes("NOT_FOUND") ||
        msg.includes("no longer available");
      if (!isModelNotFound) {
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
2. Bộ từ khóa 4 lớp để tìm xem video đã bị reup/cắt Part trên TikTok hay chưa.
   QUY TẮC NGÔN NGỮ BẮT BUỘC: TẤT CẢ từ khóa ở cả 4 lớp PHẢI DÙNG ĐÚNG NGÔN NGỮ GỐC của video YouTube (nếu video tiếng Anh thì 100% từ khóa cả 4 lớp phải là tiếng Anh, TUYỆT ĐỐI KHÔNG dịch sang tiếng Việt; chỉ dùng tiếng Việt nếu video gốc là tiếng Việt).
   - layer1 (2-3 từ khóa):
     + Từ khóa 1: Tiêu đề gốc đã lược bỏ dấu câu thừa (?, !, :, ngoặc).
     + Từ khóa 2: Biến thể đảo trật tự từ tự nhiên của tiêu đề (VD: "why was X..." -> "why X was...") hoặc tên kênh + 3-4 từ lõi.
     + Nếu có handle TikTok chính chủ thì thêm 1 từ khóa kèm @handle.
   - layer2 (3 từ khóa): 3 cụm từ khóa ngắn gọn (4-7 từ) đồng nghĩa / giật tít mà dân reup TikTok hay đặt trong caption (CÙNG NGÔN NGỮ video gốc).
   - layer3 (2-3 từ khóa): Tên thực thể lõi (nhân vật, sự kiện, show) kết hợp "part 1" hoặc "part 2" (VD: "Vegeta Sasuke part 1", "Vegeta forgiven pt 1").
   - layer4 (1-2 từ khóa): Cụm Hook mở đầu đắt giá (5-9 từ ngắn gọn) trích từ 15 giây đầu. Nếu không có transcript thì tạo cụm 5-8 từ đặc trưng từ tiêu đề.
3. trafficLight (Chấm nhãn Đèn Giao Thông rủi ro kiểm duyệt TikTok):
   - RED (ĐÈN ĐỎ): Dính án mạng/giết người, xả súng, tự tử/tự hại, chính trị gây tranh cãi, cận cảnh y tế kinh dị (kim tiêm, vết loét, máu me, phẫu thuật), 18+/khiêu dâm, đánh nhau/bạo lực nặng.
   - YELLOW (ĐÈN VÀNG): Có từ lóng/chửi thề nhẹ cần bíp, chủ đề hơi nhạy cảm, hoặc video quá mới (dưới 48h) Google có thể chưa index kịp.
   - GREEN (ĐÈN XANH): Công nghệ/AI/Crypto sạch, hài đời thường, anime, game, kiến thức, drama giải trí sạch kiểm duyệt.
   - reasons: 1-3 lý do ngắn gọn bằng tiếng Việt.`;

  const response = await callWithModelFallback((model) =>
    ai.models.generateContent({
      model,
      contents: prompt,
      config: {
        temperature: 0.2,
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            summaryVi: { type: Type.STRING },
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
          required: ["summaryVi", "keywords", "trafficLight"],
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
    keywords: KeywordLayers;
    trafficLight: { level: TrafficLightLevel; reasons: string[] };
  };

  // Đảm bảo fallback an toàn nếu lớp nào đó bị trống
  const layer1 = cleanKeywordList(parsed.keywords?.layer1, 3);
  if (layer1.length === 0) {
    layer1.push(`${youtube.title} ${youtube.channel}`.trim());
  }
  if (youtube.officialTikTokHandle && !layer1.some((k) => k.toLowerCase().includes(youtube.officialTikTokHandle!.toLowerCase()))) {
    layer1.push(`${youtube.officialTikTokHandle} ${youtube.title.split(" ").slice(0, 6).join(" ")}`);
  }

  const layer2 = cleanKeywordList(parsed.keywords?.layer2, 3);
  const layer3 = cleanKeywordList(parsed.keywords?.layer3, 3);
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
    keywords: { layer1, layer2, layer3, layer4 },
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

  // 1. Lấy nguồn từ groundingMetadata.groundingChunks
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
        snippet: `Tìm thấy qua Gemini Google Search Grounding (${title})`,
        authorHandle: extractTikTokHandleFromUrl(normalized),
        matchedLayer: 1,
        queryUsed: webSearchQueries[0] ?? "Gemini Google Search Grounding",
        source: "gemini_grounding",
      });
    }
  }

  // 2. Quét thêm URL tiktok.com xuất hiện trực tiếp trong text phản hồi
  const text = response.text ?? "";
  const urlMatches = text.match(/https?:\/\/(?:www\.|m\.)?tiktok\.com\/[^\s)\]"'<>]+/gi) ?? [];
  for (const rawUrl of urlMatches) {
    const cleaned = rawUrl.replace(/[.,;:!?]+$/, "");
    const normalized = normalizeTikTokUrl(cleaned);
    if (!normalized) continue;
    if (!byUrl.has(normalized)) {
      byUrl.set(normalized, {
        url: normalized,
        title: normalized,
        snippet: "Link TikTok được trích dẫn bởi Gemini Search Grounding",
        authorHandle: extractTikTokHandleFromUrl(normalized),
        matchedLayer: 2,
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

export async function verifyTikTokMatches(
  apiKey: string,
  youtube: YouTubeMetadata,
  summaryVi: string,
  candidates: RawTikTokCandidate[]
): Promise<{
  matches: VerifiedTikTokMatch[];
  overallStatus: OverallStatus;
  statusReason: string;
}> {
  // Tiết kiệm 100% token: không có ứng viên TikTok nào thì bỏ qua Call #2
  if (candidates.length === 0) {
    if (youtube.officialTikTokHandle || youtube.officialTikTokUrl) {
      return {
        matches: [],
        overallStatus: "OFFICIAL_TIKTOK",
        statusReason: `Phát hiện tài khoản TikTok chính chủ (${youtube.officialTikTokHandle ?? youtube.officialTikTokUrl}) trong mô tả YouTube, chưa thấy clip cắt trùng khớp trên Google.`,
      };
    }
    return {
      matches: [],
      overallStatus: "NOT_FOUND",
      statusReason: "Chưa tìm thấy clip TikTok nào trùng khớp qua bộ từ khóa 4 lớp.",
    };
  }

  const ai = createClient(apiKey);

  const candidatesPayload = candidates.map((c, idx) => ({
    index: idx,
    url: c.url,
    authorHandle: c.authorHandle,
    authorNickName: c.authorNickName ?? null,
    title: c.title,
    snippet: c.snippet,
    matchedLayer: c.matchedLayer,
    queryUsed: c.queryUsed,
    source: c.source ?? "serper",
    playCount: c.playCount ?? null,
    diggCount: c.diggCount ?? null,
    createTimeISO: c.createTimeISO ?? null,
    isPostedAfterYouTube: c.isPostedAfterYouTube ?? null,
    isRecentReupTrack: c.isRecentReupTrack ?? false,
  }));

  const prompt = `Bạn là hệ thống phát hiện REUP / CẮT PART cực kỳ nhạy giữa YouTube và TikTok.
Hãy so sánh Video YouTube gốc với danh sách ứng viên TikTok để:
(1) ĐƯA CÁC KÊNH REUP TRỰC TIẾP (cắt Part 1/2/3 hoặc reup nguyên video sau ngày đăng YouTube) LÊN TOP ĐẦU với điểm CAO NHẤT (85-98%).
(2) Vẫn giữ lại các clip cũ cùng chủ đề để tham khảo (nhưng chấm điểm thấp hơn reup trực tiếp).
(3) Loại bỏ clip hoàn toàn khác chủ đề (<40%).

[VIDEO YOUTUBE GỐC]
- Tiêu đề: ${youtube.title}
- Kênh: ${youtube.channel}
- Ngày đăng YouTube: ${youtube.uploadDate ?? "Không rõ"}
- Tóm tắt nội dung: ${summaryVi}
- Hook 15s đầu: ${youtube.hook15s || "Không có"}
- Trích đoạn nội dung chính: ${youtube.summaryExcerpt.slice(0, 800) || "Không có"}
- TikTok chính chủ trong mô tả: ${youtube.officialTikTokHandle ?? "Không có"}

[DANH SÁCH KẾT QUẢ TIKTOK TÌM ĐƯỢC]
${JSON.stringify(candidatesPayload, null, 2)}

[QUY TẮC CHẤM ĐIỂM ĐẶC BIỆT CHO KÊNH REUP]
1. ĐẶC TRỊ KÊNH REUP CẮT PART (isLikelyDirectReup = true, chấm 85–98% HIGH):
   - Rất nhiều kênh reup cắt video YouTube dài thành Part 1 / Part 2 / Part 3 trên TikTok:
     + Đăng SAU ngày đăng YouTube gốc (isPostedAfterYouTube === true) hoặc trong luồng săn reup mới (isRecentReupTrack === true).
     + Có thể mới đăng ít view / ít tim (chỉ 50–2000 views, 5–20 likes) — ĐỪNG BAO GIỜ coi thường kênh ít view, đó chính là đối thủ mới reup nóng!
     + Tiêu đề gốc được ghi thẳng lên khung hình video (TikTok tự quét OCR nên mới xuất hiện trong kết quả tìm kiếm cho đúng tiêu đề gốc!), còn caption thường là:
       * Bản đảo chữ/đồng nghĩa tiêu đề gốc (VD: "Why Do the Chinese Love AI But Americans Don't?"), HOẶC
       * Một câu tóm tắt 1 ý cụ thể nằm trong nội dung video gốc (VD: "Why ByteDance keeps AI dramas in a separate app..."), HOẶC
       * Câu nói/hook trích từ video hoặc có chữ Part 1/2/3.
   - Bất kỳ ứng viên nào có isPostedAfterYouTube === true VÀ khớp đúng chủ đề/chi tiết của video YouTube gốc -> BẮT BUỘC đặt isLikelyDirectReup = true và chấm điểm 85–98% (HIGH)!
2. CLIP CŨ CÙNG CHỦ ĐỀ (isPostedAfterYouTube === false, đăng TRƯỚC video YouTube gốc):
   - Không thể là reup trực tiếp của video YouTube này -> đặt isLikelyDirectReup = false.
   - Nếu cùng chủ đề/nhân vật/ý tưởng -> giữ lại ở mức MEDIUM (45–65%) và ghi rõ trong reason "(Clip cũ hơn YouTube — cùng chủ đề)" để không bao giờ đứng cao hơn kênh reup trực tiếp!
3. CLIP KHÁC CHỦ ĐỀ / TRÙNG TỪ NGẪU NHIÊN:
   - VD: Video YouTube nói về AI ở Trung Quốc, nhưng clip TikTok nói về vụ án/biểu tình/bảo vệ người châu Á chỉ trùng chữ "Chinese" + "American" -> chấm LOW (0–35%) để loại sạch!
4. Mỗi ứng viên trả về:
   - index, matchScore (0-100), confidence ("HIGH"|"MEDIUM"|"LOW"), isOfficialAccount (boolean), isLikelyDirectReup (boolean), reason (1 câu ngắn tiếng Việt).`;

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

  for (const ev of parsed.evaluations ?? []) {
    const src = candidates[ev.index];
    if (!src) continue;
    let score = Math.max(0, Math.min(100, Math.round(ev.matchScore)));

    const isOfficial =
      Boolean(ev.isOfficialAccount) ||
      Boolean(officialLower && src.authorHandle?.toLowerCase() === officialLower);

    // Đảm bảo nhất quán bằng code:
    // - Clip cũ đăng TRƯỚC YouTube (và không phải chính chủ) không được vượt quá 65% để nhường top cho reup trực tiếp
    // - Clip được đánh dấu reup trực tiếp sau YouTube luôn >= 85%
    const isLikelyDirectReup =
      Boolean(ev.isLikelyDirectReup) && src.isPostedAfterYouTube !== false && !isOfficial;

    if (isLikelyDirectReup && score < 85) {
      score = 88;
    } else if (src.isPostedAfterYouTube === false && !isOfficial && score > 65) {
      score = 65;
    }

    const confidence: MatchConfidence =
      score >= 70 ? "HIGH" : score >= 40 ? "MEDIUM" : "LOW";

    // Chỉ giữ HIGH hoặc MEDIUM theo đúng yêu cầu
    if (confidence === "LOW") continue;

    kept.push({
      url: src.url,
      title: src.title,
      snippet: src.snippet,
      authorHandle: src.authorHandle,
      authorNickName: src.authorNickName ?? null,
      matchScore: score,
      confidence,
      reason: ev.reason?.trim() || "Có dấu hiệu trùng nội dung.",
      isOfficialAccount: isOfficial,
      isLikelyDirectReup,
      isPostedAfterYouTube: src.isPostedAfterYouTube,
      matchedLayer: src.matchedLayer,
      playCount: src.playCount,
      diggCount: src.diggCount,
      createTimeISO: src.createTimeISO,
      source: src.source,
    });
  }

  // Luôn đưa Chính chủ & Reup trực tiếp lên đầu tiên, sau đó mới tới điểm số
  kept.sort((a, b) => {
    const aPrio = a.isOfficialAccount ? 3 : a.isLikelyDirectReup ? 2 : 1;
    const bPrio = b.isOfficialAccount ? 3 : b.isLikelyDirectReup ? 2 : 1;
    if (aPrio !== bPrio) return bPrio - aPrio;
    return b.matchScore - a.matchScore;
  });

  const hasOfficialMatch = kept.some((m) => m.isOfficialAccount);
  const hasOfficialInDesc = Boolean(youtube.officialTikTokHandle || youtube.officialTikTokUrl);
  const directReupCount = kept.filter((m) => m.isLikelyDirectReup).length;
  const highCount = kept.filter((m) => m.confidence === "HIGH").length;

  let overallStatus: OverallStatus;
  let statusReason: string;

  if (hasOfficialMatch) {
    overallStatus = "OFFICIAL_TIKTOK";
    statusReason = `Kênh chính chủ đã có TikTok và tìm thấy ${kept.length} clip khớp (cao nhất ${kept[0].matchScore}%).`;
  } else if (directReupCount > 0) {
    overallStatus = "SUSPECTED_REUP";
    statusReason = `CẢNH BÁO CAO: Phát hiện ${directReupCount} clip nghi REUP TRỰC TIẾP đăng sau YouTube (cao nhất ${kept[0].matchScore}%) cùng ${kept.length - directReupCount} clip khác cùng chủ đề.`;
  } else if (kept.length > 0) {
    overallStatus = "SUSPECTED_REUP";
    statusReason =
      highCount > 0
        ? `Tìm thấy ${highCount} clip khớp cao (tối đa ${kept[0].matchScore}%) và ${kept.length - highCount} clip khớp trung bình trên TikTok.`
        : `Chưa thấy reup trực tiếp sau ngày đăng YouTube, nhưng có ${kept.length} clip cũ hơn cùng chủ đề (tối đa ${kept[0].matchScore}%).`;
    if (hasOfficialInDesc) {
      statusReason += ` Lưu ý: mô tả YouTube cũng có link TikTok chính chủ (${youtube.officialTikTokHandle ?? "có link"}).`;
    }
  } else if (hasOfficialInDesc) {
    overallStatus = "OFFICIAL_TIKTOK";
    statusReason = `Phát hiện TikTok chính chủ (${youtube.officialTikTokHandle ?? youtube.officialTikTokUrl}) trong mô tả YouTube; các kết quả Google khác đều bị AI lọc bỏ vì khác nội dung.`;
  } else {
    overallStatus = "NOT_FOUND";
    statusReason = `Đã quét ${candidates.length} kết quả TikTok trên Google nhưng AI xác định đều khác nội dung — chưa thấy clip trùng.`;
  }

  return {
    matches: kept,
    overallStatus,
    statusReason,
  };
}

async function deepVerifySingleMatch(
  ai: GoogleGenAI,
  youtube: YouTubeMetadata,
  summaryVi: string,
  match: VerifiedTikTokMatch
): Promise<DeepVerifyResult> {
  // Chỉ soi sâu link clip /video/ cụ thể
  if (!match.url.includes("/video/")) {
    return {
      verdict: "FAILED",
      method: "failed",
      score: match.matchScore,
      explanation: "Link không phải video TikTok đơn lẻ (profile hoặc bài ảnh), bỏ qua soi transcript.",
    };
  }

  const extracted = await extractTikTokContent(match.url);
  if (extracted.method === "failed" || extracted.method === "none") {
    return {
      verdict: "FAILED",
      method: "failed",
      score: match.matchScore,
      explanation: extracted.error || "Không thể đọc phụ đề hoặc audio của clip TikTok này.",
    };
  }

  const ytScript = (youtube.fullTranscript || youtube.summaryExcerpt || youtube.description || "").slice(
    0,
    12000
  );

  const sharedInstructions = `Bạn là chuyên gia pháp y nội dung (Content Forensics) đối chiếu 1-1 giữa video YouTube gốc và 1 clip TikTok.
Hãy xác định chính xác xem clip TikTok này có phải là REUP / CẮT PART từ video YouTube gốc hay không!

[VIDEO YOUTUBE GỐC]
- Tiêu đề: ${youtube.title}
- Kênh: ${youtube.channel}
- Ngày đăng YouTube: ${youtube.uploadDate ?? "Không rõ"}
- Tóm tắt: ${summaryVi}
- Transcript đầy đủ của YouTube gốc:
"""
${ytScript || "(Video YouTube không có transcript — đối chiếu theo tiêu đề & tóm tắt)"}
"""

[THÔNG TIN CLIP TIKTOK ĐANG SOI]
- Tài khoản: ${match.authorNickName ? `${match.authorNickName} (${match.authorHandle ?? ""})` : match.authorHandle ?? "Không rõ"}
- Ngày đăng TikTok: ${match.createTimeISO?.slice(0, 10) ?? "Không rõ"}
- Caption TikTok: ${extracted.caption || match.title}

[PHÂN LOẠI BẮT BUỘC — verdict]
- "EXACT_REUP" (score 90-100): Giọng nói / lời thoại (hoặc chữ trên khung hình) của TikTok trùng trực tiếp với một phân đoạn (Part 1, Part 2, Part 3...) trong video YouTube gốc, kể cả đã cắt ghép/tua nhẹ.
- "SCRIPT_COPY" (score 70-89): Người làm TikTok tự thu giọng lại (hoặc dịch sang ngôn ngữ khác) nhưng sao chép sát kịch bản, ví dụ, lập luận chi tiết từ video YouTube gốc.
- "SAME_TOPIC_ONLY" (score 40-69): Cùng chủ đề/nhân vật chung chung nhưng góc nhìn, lời thoại và nội dung hoàn toàn tự làm riêng (hoặc là clip cũ đăng trước YouTube).
- "UNRELATED" (score 0-35): Nội dung thực tế trong clip TikTok hoàn toàn khác video YouTube gốc.

Trả về JSON gồm:
- verdict: "EXACT_REUP" | "SCRIPT_COPY" | "SAME_TOPIC_ONLY" | "UNRELATED"
- score: số nguyên 0-100
- matchedQuote: trích dẫn 1 câu thoại/đoạn trùng khớp tiêu biểu (tối đa 160 ký tự) nếu có, nếu không trùng thì để chuỗi rỗng ""
- tikTokExcerpt: tóm tắt/trích 1 câu nội dung chính nghe/đọc được trong clip TikTok (tối đa 160 ký tự)
- explanation: 1-2 câu tiếng Việt kết luận cực kỳ rõ ràng.`;

  const responseSchema = {
    type: Type.OBJECT,
    properties: {
      verdict: {
        type: Type.STRING,
        enum: ["EXACT_REUP", "SCRIPT_COPY", "SAME_TOPIC_ONLY", "UNRELATED"],
      },
      score: { type: Type.INTEGER },
      matchedQuote: { type: Type.STRING },
      tikTokExcerpt: { type: Type.STRING },
      explanation: { type: Type.STRING },
    },
    required: ["verdict", "score", "matchedQuote", "tikTokExcerpt", "explanation"],
  };

  try {
    if (extracted.method === "subtitle") {
      const prompt = `${sharedInstructions}

[PHỤ ĐỀ (TRANSCRIPT) TRÍCH TỪ CLIP TIKTOK]
"""
${extracted.transcript.slice(0, 5000)}
"""`;

      const res = await callWithModelFallback((model) =>
        ai.models.generateContent({
          model,
          contents: prompt,
          config: {
            temperature: 0.1,
            responseMimeType: "application/json",
            responseSchema,
          },
        })
      );

      const data = JSON.parse((res.text ?? "").trim()) as {
        verdict: DeepVerifyVerdict;
        score: number;
        matchedQuote?: string;
        tikTokExcerpt?: string;
        explanation: string;
      };

      return {
        verdict: data.verdict,
        method: "subtitle",
        score: Math.max(0, Math.min(100, Math.round(data.score))),
        matchedQuote: data.matchedQuote?.trim() || null,
        tikTokExcerpt: data.tikTokExcerpt?.trim() || extracted.transcript.slice(0, 140),
        explanation: data.explanation?.trim() || "Đã đối chiếu phụ đề TikTok với transcript YouTube.",
      };
    }

    // Fallback Multimodal: gửi file audio/video nhẹ (<= 8MB) cho Gemini nghe & đọc chữ trực tiếp
    try {
      const fileBuf = fs.readFileSync(extracted.mediaPath);
      const base64Data = fileBuf.toString("base64");

      const prompt = `${sharedInstructions}

Hãy NGHE kỹ lời thoại (và đọc chữ in trên khung hình nếu là video) trong file media TikTok đính kèm rồi đối chiếu trực tiếp với Transcript YouTube gốc ở trên!`;

      const res = await callWithModelFallback((model) =>
        ai.models.generateContent({
          model,
          contents: [
            {
              inlineData: {
                mimeType: extracted.mimeType,
                data: base64Data,
              },
            },
            prompt,
          ],
          config: {
            temperature: 0.1,
            responseMimeType: "application/json",
            responseSchema,
          },
        })
      );

      const data = JSON.parse((res.text ?? "").trim()) as {
        verdict: DeepVerifyVerdict;
        score: number;
        matchedQuote?: string;
        tikTokExcerpt?: string;
        explanation: string;
      };

      return {
        verdict: data.verdict,
        method: "audio_gemini",
        score: Math.max(0, Math.min(100, Math.round(data.score))),
        matchedQuote: data.matchedQuote?.trim() || null,
        tikTokExcerpt: data.tikTokExcerpt?.trim() || null,
        explanation: data.explanation?.trim() || "Gemini đã nghe trực tiếp âm thanh clip TikTok và đối chiếu.",
      };
    } finally {
      cleanupTikTokTempDir(extracted.tempDir);
    }
  } catch (err) {
    if (extracted.method === "audio_gemini") {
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
 * Tự động soi sâu Transcript / Audio cho Top N (mặc định 5) clip TikTok nghi ngờ nhất.
 * Chạy song song tối đa 3 clip cùng lúc để nhanh và an toàn cho gói RAM 512MB.
 */
export async function deepVerifyTopTikTokMatches(
  apiKey: string,
  youtube: YouTubeMetadata,
  summaryVi: string,
  matches: VerifiedTikTokMatch[],
  topN = 5
): Promise<{
  matches: VerifiedTikTokMatch[];
  overallStatus: OverallStatus;
  statusReason: string;
}> {
  if (matches.length === 0) {
    const hasOfficialInDesc = Boolean(youtube.officialTikTokHandle || youtube.officialTikTokUrl);
    return {
      matches,
      overallStatus: hasOfficialInDesc ? "OFFICIAL_TIKTOK" : "NOT_FOUND",
      statusReason: hasOfficialInDesc
        ? `Phát hiện tài khoản TikTok chính chủ (${youtube.officialTikTokHandle ?? youtube.officialTikTokUrl}) trong mô tả YouTube.`
        : "Chưa tìm thấy clip TikTok nào trùng khớp.",
    };
  }

  const ai = createClient(apiKey);
  const updated = matches.map((m) => ({ ...m }));

  // Chọn tối đa topN clip /video/ đứng đầu danh sách để soi sâu
  const targetIndices: number[] = [];
  for (let i = 0; i < updated.length && targetIndices.length < topN; i++) {
    if (updated[i].url.includes("/video/")) {
      targetIndices.push(i);
    }
  }

  // Worker pool concurrency = 3
  const CONCURRENCY = 3;
  let cursor = 0;
  const workers = Array.from({ length: Math.min(CONCURRENCY, targetIndices.length) }, async () => {
    while (cursor < targetIndices.length) {
      const idx = targetIndices[cursor++];
      const item = updated[idx];
      const dv = await deepVerifySingleMatch(ai, youtube, summaryVi, item);
      item.deepVerify = dv;

      if (dv.verdict === "EXACT_REUP") {
        item.matchScore = Math.max(92, dv.score);
        item.confidence = "HIGH";
        if (!item.isOfficialAccount) item.isLikelyDirectReup = true;
      } else if (dv.verdict === "SCRIPT_COPY") {
        item.matchScore = Math.max(76, dv.score);
        item.confidence = "HIGH";
        if (!item.isOfficialAccount) item.isLikelyDirectReup = true;
      } else if (dv.verdict === "SAME_TOPIC_ONLY") {
        item.matchScore = Math.min(65, Math.max(42, dv.score));
        item.confidence = "MEDIUM";
        item.isLikelyDirectReup = false;
      } else if (dv.verdict === "UNRELATED") {
        item.matchScore = Math.min(30, dv.score);
        item.confidence = "LOW";
        item.isLikelyDirectReup = false;
      }
    }
  });

  await Promise.all(workers);

  // Sắp xếp lại: Chính chủ -> EXACT_REUP -> SCRIPT_COPY -> isLikelyDirectReup -> còn lại -> UNRELATED xuống cuối
  const rankVerdict = (m: VerifiedTikTokMatch): number => {
    if (m.isOfficialAccount) return 6;
    if (m.deepVerify?.verdict === "EXACT_REUP") return 5;
    if (m.deepVerify?.verdict === "SCRIPT_COPY") return 4;
    if (m.isLikelyDirectReup) return 3;
    if (m.deepVerify?.verdict === "UNRELATED") return 0;
    return 2;
  };

  updated.sort((a, b) => {
    const pa = rankVerdict(a);
    const pb = rankVerdict(b);
    if (pa !== pb) return pb - pa;
    return b.matchScore - a.matchScore;
  });

  // Tính lại trạng thái tổng dựa trên kết quả soi sâu thực tế
  const hasOfficialMatch = updated.some(
    (m) => m.isOfficialAccount && m.deepVerify?.verdict !== "UNRELATED"
  );
  const hasOfficialInDesc = Boolean(youtube.officialTikTokHandle || youtube.officialTikTokUrl);
  const exactReups = updated.filter((m) => m.deepVerify?.verdict === "EXACT_REUP").length;
  const scriptCopies = updated.filter((m) => m.deepVerify?.verdict === "SCRIPT_COPY").length;
  const nonUnrelated = updated.filter((m) => m.deepVerify?.verdict !== "UNRELATED");

  let overallStatus: OverallStatus;
  let statusReason: string;

  if (hasOfficialMatch) {
    overallStatus = "OFFICIAL_TIKTOK";
    statusReason = `Kênh chính chủ đã có TikTok và đã soi sâu Top ${targetIndices.length} clip (khớp cao nhất ${updated[0].matchScore}%).`;
  } else if (exactReups > 0 || scriptCopies > 0) {
    overallStatus = "SUSPECTED_REUP";
    const parts: string[] = [];
    if (exactReups > 0) parts.push(`${exactReups} clip REUP NGUYÊN BẢN / CẮT PART`);
    if (scriptCopies > 0) parts.push(`${scriptCopies} clip XÀO LẠI KỊCH BẢN`);
    statusReason = `ĐÃ XÁC MINH TRANSCRIPT/AUDIO (Top ${targetIndices.length}): Phát hiện ${parts.join(" và ")} — mức khớp cao nhất ${updated[0].matchScore}%!`;
  } else if (nonUnrelated.length > 0) {
    overallStatus = "SUSPECTED_REUP";
    statusReason = `Đã soi sâu Transcript/Audio Top ${targetIndices.length} clip: chưa thấy cắt nguyên giọng, nhưng có ${nonUnrelated.length} clip liên quan cùng chủ đề (cao nhất ${nonUnrelated[0].matchScore}%).`;
  } else if (hasOfficialInDesc) {
    overallStatus = "OFFICIAL_TIKTOK";
    statusReason = `Phát hiện TikTok chính chủ (${youtube.officialTikTokHandle ?? youtube.officialTikTokUrl}) trong mô tả; Top ${targetIndices.length} clip đã soi sâu đều khác nội dung.`;
  } else {
    overallStatus = "NOT_FOUND";
    statusReason = `Đã soi sâu Transcript/Audio Top ${targetIndices.length} clip nghi ngờ nhất — tất cả đều KHÁC nội dung với video YouTube gốc!`;
  }

  return {
    matches: updated,
    overallStatus,
    statusReason,
  };
}
