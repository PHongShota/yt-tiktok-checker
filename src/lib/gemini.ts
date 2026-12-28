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

const PRIMARY_MODEL = (process.env.GEMINI_MODEL || "gemini-3.5-flash-lite")
  .replace(/^models\//i, "")
  .trim();

// Chỉ giữ các model Gemini 3.x đang hoạt động; loại bỏ model 2.5 đã bị Google khóa với user mới (404)
// và model sai tên (gemini-3.0-flash) từng gây che mất lỗi thực khi fallback.
const MODEL_CANDIDATES = Array.from(
  new Set(
    [
      PRIMARY_MODEL,
      "gemini-3.5-flash-lite",
      "gemini-3.1-flash-lite",
      "gemini-3.5-flash",
      "gemini-3.6-flash",
      "gemini-3-flash-preview",
    ].filter(Boolean)
  )
);

const UNAVAILABLE_MODEL_TTL_MS = 30 * 60 * 1000;
const DISCOVERED_MODELS_TTL_MS = 10 * 60 * 1000;

const clientKeyFingerprints = new WeakMap<GoogleGenAI, string>();
const unavailableModelsByKey = new Map<string, Map<string, number>>();
const discoveredModelsByKey = new Map<string, { at: number; models: string[] }>();

function getClientKeyId(ai: GoogleGenAI): string {
  return clientKeyFingerprints.get(ai) ?? "default";
}

function markModelUnavailable(ai: GoogleGenAI, model: string): void {
  const keyId = getClientKeyId(ai);
  let bucket = unavailableModelsByKey.get(keyId);
  if (!bucket) {
    bucket = new Map<string, number>();
    unavailableModelsByKey.set(keyId, bucket);
  }
  bucket.set(model, Date.now());
}

function clearModelUnavailable(ai: GoogleGenAI, model: string): void {
  unavailableModelsByKey.get(getClientKeyId(ai))?.delete(model);
}

function isModelMarkedUnavailable(ai: GoogleGenAI, model: string): boolean {
  const bucket = unavailableModelsByKey.get(getClientKeyId(ai));
  const markedAt = bucket?.get(model);
  if (!markedAt) return false;
  if (Date.now() - markedAt > UNAVAILABLE_MODEL_TTL_MS) {
    bucket?.delete(model);
    return false;
  }
  return true;
}

type GeminiErrorKind = "not_found" | "quota" | "overloaded" | "timeout" | "other";

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`TIMEOUT: ${label} quá thời gian chờ (${Math.round(ms / 1000)}s).`));
    }, ms);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

function classifyGeminiError(err: unknown): { kind: GeminiErrorKind; message: string } {
  const message = err instanceof Error ? err.message : String(err);
  const lower = message.toLowerCase();
  if (message.startsWith("TIMEOUT:") || lower.includes("etimedout") || lower.includes("aborted")) {
    return { kind: "timeout", message };
  }
  if (
    message.includes("404") ||
    message.includes("NOT_FOUND") ||
    lower.includes("no longer available") ||
    lower.includes("is not found for api version")
  ) {
    return { kind: "not_found", message };
  }
  if (
    message.includes("429") ||
    message.includes("RESOURCE_EXHAUSTED") ||
    lower.includes("quota") ||
    lower.includes("rate limit")
  ) {
    return { kind: "quota", message };
  }
  if (
    message.includes("503") ||
    message.includes("UNAVAILABLE") ||
    lower.includes("high demand") ||
    lower.includes("overloaded")
  ) {
    return { kind: "overloaded", message };
  }
  return { kind: "other", message };
}

function extractReadableErrorMessage(raw: string): string {
  const trimmed = raw.trim();
  const jsonStart = trimmed.indexOf("{");
  if (jsonStart >= 0) {
    try {
      const parsed = JSON.parse(trimmed.slice(jsonStart)) as {
        error?: { message?: string };
        message?: string;
      };
      const nested = parsed?.error?.message || parsed?.message;
      if (typeof nested === "string" && nested.trim()) {
        return nested.trim().slice(0, 260);
      }
    } catch {
      // Giữ nguyên chuỗi thô nếu không phải JSON hợp lệ
    }
  }
  return trimmed.slice(0, 260);
}

function scoreDiscoveredModel(modelId: string): number {
  const lower = modelId.toLowerCase();
  const verMatch = lower.match(/^gemini-(\d+)(?:\.(\d+))?/);
  const major = verMatch ? Number(verMatch[1]) : 0;
  const minor = verMatch && verMatch[2] ? Number(verMatch[2]) : 0;
  let score = major * 100 + minor * 10;
  if (lower.includes("flash-lite")) score += 45;
  else if (lower.includes("flash")) score += 30;
  if (!lower.includes("preview") && !lower.includes("exp")) score += 5;
  return score;
}

async function discoverLiveFlashModels(ai: GoogleGenAI): Promise<string[]> {
  const keyId = getClientKeyId(ai);
  const cached = discoveredModelsByKey.get(keyId);
  if (cached && Date.now() - cached.at < DISCOVERED_MODELS_TTL_MS) {
    return cached.models;
  }

  try {
    const pager = await withTimeout(
      ai.models.list({ config: { pageSize: 100 } }),
      8_000,
      "Gemini models.list"
    );
    const found: string[] = [];
    let scanned = 0;

    for await (const m of pager) {
      scanned++;
      if (scanned > 150) break;

      const id = (m.name || "").replace(/^models\//i, "").trim();
      if (!id || !id.toLowerCase().startsWith("gemini-")) continue;

      if (
        Array.isArray(m.supportedActions) &&
        m.supportedActions.length > 0 &&
        !m.supportedActions.includes("generateContent")
      ) {
        continue;
      }

      // Loại model chuyên biệt / đời cũ đã bị khóa với key mới
      if (
        /(embedding|imagen|veo|tts|audio|transcribe|robotics|computer-use|image|live|aqa|bisociative|learnlm|^gemini-(1\.|2\.0|2\.5))/i.test(
          id
        )
      ) {
        continue;
      }

      if (!id.toLowerCase().includes("flash")) continue;
      found.push(id);
    }

    const sorted = Array.from(new Set(found)).sort(
      (a, b) => scoreDiscoveredModel(b) - scoreDiscoveredModel(a)
    );
    discoveredModelsByKey.set(keyId, { at: Date.now(), models: sorted });
    return sorted;
  } catch {
    return [];
  }
}

async function withRetry<T>(fn: () => Promise<T>, maxRetries = 1): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      const { kind } = classifyGeminiError(err);
      const isRetryable = kind === "quota" || kind === "overloaded";
      if (!isRetryable || attempt === maxRetries) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 1200 * (attempt + 1)));
    }
  }
  throw lastError;
}

async function callWithModelFallback<T>(
  ai: GoogleGenAI,
  runner: (model: string) => Promise<T>,
  options?: { timeoutMs?: number; maxModels?: number }
): Promise<T> {
  const perCallTimeoutMs = options?.timeoutMs ?? 25_000;
  const maxModels = options?.maxModels ?? 3;
  const failures: { model: string; kind: GeminiErrorKind; message: string }[] = [];
  const tried = new Set<string>();
  let nonNotFoundAttempts = 0;

  const tryCandidate = async (model: string): Promise<{ ok: true; value: T } | { ok: false }> => {
    tried.add(model);
    try {
      const value = await withRetry(
        () => withTimeout(runner(model), perCallTimeoutMs, `Gemini ${model}`),
        1
      );
      return { ok: true, value };
    } catch (err) {
      const { kind, message } = classifyGeminiError(err);
      if (kind === "other") {
        throw err;
      }
      if (kind === "not_found") {
        markModelUnavailable(ai, model);
      } else {
        nonNotFoundAttempts++;
      }
      failures.push({ model, kind, message });
      return { ok: false };
    }
  };

  for (const model of MODEL_CANDIDATES) {
    if (isModelMarkedUnavailable(ai, model)) continue;
    const res = await tryCandidate(model);
    if (res.ok) return res.value;
    if (nonNotFoundAttempts >= maxModels) break;
  }

  // Safety net: tự dò danh sách model Flash đang bật thực tế trên chính API key này (chỉ khi chưa chạm giới hạn thử)
  if (nonNotFoundAttempts < maxModels) {
    const discovered = await discoverLiveFlashModels(ai);
    let dynamicTried = 0;
    for (const model of discovered) {
      if (tried.has(model) || isModelMarkedUnavailable(ai, model)) continue;
      dynamicTried++;
      const res = await tryCandidate(model);
      if (res.ok) return res.value;
      if (dynamicTried >= 2 || nonNotFoundAttempts >= maxModels) break;
    }
  }

  // Nếu trước đó toàn bộ static model bị đánh dấu unavailable nhưng dynamic cũng không tìm ra -> thử lại PRIMARY_MODEL 1 lần
  if (failures.length === 0 && PRIMARY_MODEL && !tried.has(PRIMARY_MODEL)) {
    clearModelUnavailable(ai, PRIMARY_MODEL);
    const res = await tryCandidate(PRIMARY_MODEL);
    if (res.ok) return res.value;
  }

  const triedList = failures.map((f) => f.model).join(", ") || PRIMARY_MODEL;
  const timeoutFailure = failures.find((f) => f.kind === "timeout");
  if (timeoutFailure) {
    throw new Error(
      `Gemini phản hồi quá chậm/treo kết nối (${triedList}). Đã tự ngắt để tránh đứng tool.`
    );
  }
  const quotaFailure = failures.find((f) => f.kind === "quota");
  if (quotaFailure) {
    throw new Error(
      `Gemini API chạm giới hạn quota/tốc độ (429) trên các model (${triedList}). Hãy đợi ~1 phút hoặc đổi Gemini API Key khác trong Cài đặt. Chi tiết (${quotaFailure.model}): ${extractReadableErrorMessage(quotaFailure.message)}`
    );
  }

  const overloadedFailure = failures.find((f) => f.kind === "overloaded");
  if (overloadedFailure) {
    throw new Error(
      `Máy chủ Google Gemini đang quá tải tạm thời (503) trên các model (${triedList}). Vui lòng thử lại sau ít giây. Chi tiết (${overloadedFailure.model}): ${extractReadableErrorMessage(overloadedFailure.message)}`
    );
  }

  const primaryFailure = failures[0];
  if (primaryFailure) {
    throw new Error(
      `Không tìm thấy model Gemini khả dụng (đã thử: ${triedList}). Chi tiết (${primaryFailure.model}): ${extractReadableErrorMessage(primaryFailure.message)}`
    );
  }

  throw new Error("Không thể kết nối tới Gemini API.");
}

function createClient(apiKey: string): GoogleGenAI {
  const trimmed = apiKey.trim();
  if (!trimmed) {
    throw new Error("Chưa cấu hình GEMINI_API_KEY. Hãy mở phần Cài đặt (Settings) để nhập key.");
  }
  const client = new GoogleGenAI({ apiKey: trimmed });
  const fingerprint =
    trimmed.length > 10 ? `${trimmed.slice(0, 6)}:${trimmed.slice(-4)}` : `len:${trimmed.length}`;
  clientKeyFingerprints.set(client, fingerprint);
  return client;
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
   - layer2 (3 từ khóa): 3 cụm từ khóa ngắn gọn (4-7 từ) đồng nghĩa / chủ động / giật tít mà dân reup TikTok hoặc YouTube A/B test tiêu đề hay dùng (CÙNG NGÔN NGỮ video gốc). Ví dụ: "why was vegeta forgiven, but sasuke wasn't?" -> ["why fans forgave vegeta but hated sasuke", "vegeta forgiven sasuke hated", "why everyone forgave vegeta not sasuke"].
   - layer3 (2-3 từ khóa): Từ khóa 1 là cụm thực thể lõi + hành động ngắn gọn (3-5 từ, KHÔNG ép cứng chữ "part 1" để bắt được cả Part 2/3 hoặc clip không ghi Part ở caption, VD: "vegeta forgiven sasuke"); từ khóa 2-3 kết hợp "part 1" / "part 2" (VD: "vegeta sasuke part 1", "vegeta sasuke part 2").
   - layer4 (1-2 từ khóa): Cụm Hook mở đầu đắt giá (5-9 từ ngắn gọn) trích từ 15 giây đầu. Nếu không có transcript thì tạo cụm 5-8 từ đặc trưng từ tiêu đề.
3. trafficLight (Chấm nhãn Đèn Giao Thông rủi ro kiểm duyệt TikTok):
   - RED (ĐÈN ĐỎ): Dính án mạng/giết người, xả súng, tự tử/tự hại, chính trị gây tranh cãi, cận cảnh y tế kinh dị (kim tiêm, vết loét, máu me, phẫu thuật), 18+/khiêu dâm, đánh nhau/bạo lực nặng.
   - YELLOW (ĐÈN VÀNG): Có từ lóng/chửi thề nhẹ cần bíp, chủ đề hơi nhạy cảm, hoặc video quá mới (dưới 48h) Google có thể chưa index kịp.
   - GREEN (ĐÈN XANH): Công nghệ/AI/Crypto sạch, hài đời thường, anime, game, kiến thức, drama giải trí sạch kiểm duyệt.
   - reasons: 1-3 lý do ngắn gọn bằng tiếng Việt.`;

  const response = await callWithModelFallback(ai, (model) =>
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

  const response = await callWithModelFallback(ai, (model) =>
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
    authorHandle: c.authorHandle,
    authorNickName: c.authorNickName ?? null,
    title: c.title.slice(0, 120),
    snippet: c.snippet.slice(0, 160),
    matchedLayer: c.matchedLayer,
    playCount: c.playCount ?? null,
    diggCount: c.diggCount ?? null,
    createTimeISO: c.createTimeISO?.slice(0, 10) ?? null,
    isPostedAfterYouTube: c.isPostedAfterYouTube ?? null,
    isRecentReupTrack: c.isRecentReupTrack ?? false,
    searchRank: c.searchRank ?? null,
    isHashtagOnlyCaption: isHashtagOnlyOrMinimalCaption(c.title),
  }));

  const prompt = `Bạn là hệ thống phát hiện REUP / CẮT PART cực kỳ chính xác giữa YouTube và TikTok.
Hãy so sánh Video YouTube gốc với danh sách ứng viên TikTok để:
(1) ĐƯA CÁC KÊNH REUP TRỰC TIẾP (cắt Part 1/2/3 hoặc reup nguyên video sau ngày đăng YouTube, hoặc clip mới đứng Top tìm kiếm với caption chỉ toàn hashtag do giấu tiêu đề vào chữ trên video OCR) LÊN TOP ĐẦU với điểm CAO NHẤT (85-98%).
(2) Giữ lại các clip cũ hoặc clip chỉ bàn chung 1 phần chủ đề ở mức MEDIUM (45-64%, isLikelyDirectReup = false) để tham khảo — TUYỆT ĐỐI KHÔNG gắn nhãn REUP TRỰC TIẾP cho chúng.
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
${JSON.stringify(candidatesPayload)}

[QUY TẮC CHẤM ĐIỂM ĐẶC BIỆT CHO KÊNH REUP]
1. ĐẶC TRỊ KÊNH REUP CẮT PART & REUP GIẤU TIÊU ĐỀ TRÊN VIDEO OCR (isLikelyDirectReup = true, chấm 85–98% HIGH):
   - Rất nhiều kênh reup cắt video YouTube dài thành Part 1 / Part 2 / Part 3 trên TikTok:
     + Đăng SAU ngày đăng YouTube gốc (isPostedAfterYouTube === true) hoặc nằm trong luồng săn reup mới (isRecentReupTrack === true).
     + Có thể mới đăng ít view / ít tim (chỉ 50–2000 views, 5–50 likes) — ĐỪNG BAO GIỜ coi thường kênh ít view, đó chính là đối thủ mới reup nóng!
     + ĐẶC BIỆT LƯU Ý CAPTION CHỈ TOÀN HASHTAG (isHashtagOnlyCaption === true, VD: "#anime #dragonball #naruto"):
       * Dân reup rất hay để caption chỉ toàn hashtag và IN THẲNG tiêu đề gốc ("This Is Why Fans Forgave Vegeta But Hated Sasuke | Part 2") lên khung hình video!
       * TikTok Search tự quét OCR chữ trên video + giọng nói nên mới đẩy clip caption-toàn-hashtag đó lên Top #1-#6!
       * Do đó, nếu một ứng viên có isHashtagOnlyCaption === true VÀ nằm trong Top #1-#6 của luồng săn reup mới (isRecentReupTrack === true) hoặc isPostedAfterYouTube === true -> BẮT BUỘC đặt isLikelyDirectReup = true, matchScore 84–90 (HIGH) để đưa vào soi sâu!
     + Hoặc caption là bản đảo chữ/đồng nghĩa sát toàn bộ luận điểm video gốc, hoặc có chữ Part 1/2/3.
2. PHÂN BIỆT CHẶT "REUP TRỰC TIẾP" vs "CHỈ CÙNG CHỦ ĐỀ / BÀN RIÊNG 1 NHÂN VẬT":
   - Nếu video YouTube so sánh/phân tích 2 đối tượng (VD: so sánh Vegeta vs Sasuke về việc được tha thứ), còn clip TikTok CHỈ bàn chung chung về 1 nhân vật đơn lẻ (VD: "Vegeta is the King of Deuteragonists", "Sasuke wasn't able to forgive...", "Sasuke... Your Sins Are Forgiven #jesus") -> KHÔNG PHẢI REUP TRỰC TIẾP! Bắt buộc đặt isLikelyDirectReup = false và chỉ chấm MEDIUM (45–62%)!
   - Nếu Ngày đăng YouTube là "Không rõ" (isPostedAfterYouTube === null): KHÔNG tự động gán isLikelyDirectReup = true cho clip cũ đăng nhiều tháng trước trừ khi caption khớp cực sát toàn bộ câu tiêu đề gốc!
3. CLIP CŨ CÙNG CHỦ ĐỀ (isPostedAfterYouTube === false, đăng TRƯỚC video YouTube gốc):
   - Không thể là reup trực tiếp của video YouTube này -> đặt isLikelyDirectReup = false.
   - Nếu cùng chủ đề/nhân vật/ý tưởng -> giữ lại ở mức MEDIUM (45–64%) và ghi rõ trong reason "(Clip cũ hơn YouTube — cùng chủ đề)".
4. CLIP KHÁC CHỦ ĐỀ / TRÙNG TỪ NGẪU NHIÊN:
   - Chấm LOW (0–35%) để loại sạch!
5. Mỗi ứng viên trả về:
   - index, matchScore (0-100), confidence ("HIGH"|"MEDIUM"|"LOW"), isOfficialAccount (boolean), isLikelyDirectReup (boolean), reason (1 câu ngắn tiếng Việt).`;

  const response = await callWithModelFallback(ai, (model) =>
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
    let score = Math.max(0, Math.min(100, Math.round(ev.matchScore)));

    const isOfficial =
      Boolean(ev.isOfficialAccount) ||
      Boolean(officialLower && src.authorHandle?.toLowerCase() === officialLower);

    const isFreshRecentSuspect =
      !isOfficial &&
      src.isPostedAfterYouTube !== false &&
      Boolean(src.isRecentReupTrack) &&
      (src.searchRank ?? 99) <= 5 &&
      (isHashtagOnlyOrMinimalCaption(src.title) || !isOlderThanDays(src.createTimeISO, 30));

    // Đảm bảo nhất quán bằng code:
    // - Clip cũ đăng TRƯỚC YouTube (và không phải chính chủ) không được vượt quá 65% để nhường top cho reup trực tiếp
    // - Nếu không rõ ngày đăng YouTube (isPostedAfterYouTube === undefined) mà clip TikTok cũ > 90 ngày & không từ luồng recent -> không gán REUP TRỰC TIẾP ảo
    // - Clip mới nằm Top #1-#5 luồng Săn Reup Mới (kể cả caption chỉ toàn hashtag hay tóm tắt ngắn 10-20 tim) -> bắt buộc giữ lại để soi sâu OCR/Audio!
    let isLikelyDirectReup =
      (Boolean(ev.isLikelyDirectReup) || isFreshRecentSuspect) &&
      src.isPostedAfterYouTube !== false &&
      !isOfficial;

    if (
      src.isPostedAfterYouTube === undefined &&
      !src.isRecentReupTrack &&
      isOlderThanDays(src.createTimeISO, 90) &&
      score < 92
    ) {
      isLikelyDirectReup = false;
      score = Math.min(score, 64);
    }

    if (isFreshRecentSuspect) {
      score = Math.max(score, 85);
    } else if (isLikelyDirectReup && score < 85) {
      score = 86;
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
      reason:
        isFreshRecentSuspect && score <= 85
          ? `${ev.reason?.trim() || "Clip mới đăng khớp top tìm kiếm TikTok"} (Nghi reup mới — Top #${src.searchRank} TikTok)`
          : ev.reason?.trim() || "Có dấu hiệu trùng nội dung.",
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

  // Lưới an toàn: nếu Gemini bỏ sót không chấm điểm 1 clip Top #1-#3 trong luồng Săn Reup Mới có caption toàn hashtag -> vẫn giữ lại để soi sâu!
  for (let idx = 0; idx < candidates.length; idx++) {
    if (evaluatedIndices.has(idx)) continue;
    const src = candidates[idx];
    if (
      src.isRecentReupTrack &&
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
        matchScore: 85,
        confidence: "HIGH",
        reason: `Top #${src.searchRank} luồng Săn Reup Mới với caption chỉ toàn hashtag — nghi giấu tiêu đề trên khung hình video (OCR).`,
        isOfficialAccount: false,
        isLikelyDirectReup: true,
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

  // Luôn đưa Chính chủ & Reup trực tiếp lên đầu tiên (ưu tiên chắc chắn đăng sau YouTube + luồng mới + rank cao)
  kept.sort((a, b) => {
    const aPrio = a.isOfficialAccount
      ? 5
      : a.isLikelyDirectReup && a.isPostedAfterYouTube === true
        ? 4
        : a.isLikelyDirectReup && a.isRecentReupTrack
          ? 3
          : a.isLikelyDirectReup
            ? 2
            : 1;
    const bPrio = b.isOfficialAccount
      ? 5
      : b.isLikelyDirectReup && b.isPostedAfterYouTube === true
        ? 4
        : b.isLikelyDirectReup && b.isRecentReupTrack
          ? 3
          : b.isLikelyDirectReup
            ? 2
            : 1;
    if (aPrio !== bPrio) return bPrio - aPrio;
    if (b.matchScore !== a.matchScore) return b.matchScore - a.matchScore;
    return (a.searchRank ?? 99) - (b.searchRank ?? 99);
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

async function deepVerifySingleMatch(
  ai: GoogleGenAI,
  youtube: YouTubeMetadata,
  summaryVi: string,
  match: VerifiedTikTokMatch,
  options?: { fastOnly?: boolean }
): Promise<DeepVerifyResult> {
  const fastOnly = Boolean(options?.fastOnly);

  // Chỉ soi sâu link clip /video/ cụ thể
  if (!match.url.includes("/video/")) {
    return {
      verdict: "FAILED",
      method: "failed",
      score: match.matchScore,
      explanation: "Link không phải video TikTok đơn lẻ (profile hoặc bài ảnh), bỏ qua soi transcript.",
    };
  }

  // Vòng 1 siêu tốc (~1-2s): Tận dụng link phụ đề Apify + ảnh bìa coverUrl (KHÔNG cần spawn Python/yt-dlp!)
  let [apifySubtitle, coverInline] = await Promise.all([
    fetchApifySubtitleText(match.subtitleUrl),
    fetchCoverImageInlineData(match.coverUrl),
  ]);

  let extracted: Awaited<ReturnType<typeof extractTikTokContent>> | null = null;
  if (!apifySubtitle && !fastOnly) {
    extracted = await extractTikTokContent(match.url);
    // Nếu Serper không có sẵn coverUrl nhưng extract_tiktok.py trả về thumbnailUrl -> lấy thêm ảnh bìa để Gemini vừa nghe audio vừa OCR chữ trên video!
    if (!coverInline && extracted && "thumbnailUrl" in extracted && extracted.thumbnailUrl) {
      coverInline = await fetchCoverImageInlineData(extracted.thumbnailUrl);
    }
  }

  const effectiveSubtitle =
    apifySubtitle || (extracted?.method === "subtitle" ? extracted.transcript : null);

  // Nếu không có phụ đề lẫn file media nhưng CÓ ảnh bìa coverUrl -> vẫn soi chữ in trên ảnh bìa (OCR) qua Gemini Vision!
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

  const sharedInstructions = `Bạn là chuyên gia pháp y nội dung (Content Forensics) đối chiếu 1-1 giữa video YouTube gốc và 1 clip TikTok.
Hãy xác định chính xác xem clip TikTok này có phải là REUP / CẮT PART từ video YouTube gốc hay không!

[VIDEO YOUTUBE GỐC]
- Tiêu đề: ${youtube.title}
- Kênh: ${youtube.channel}
- Ngày đăng YouTube: ${youtube.uploadDate ?? "Không rõ"}
- Tóm tắt: ${summaryVi}
- Transcript đầy đủ của YouTube gốc:
"""
${ytScript || "(Video YouTube không có transcript — đối chiếu theo tiêu đề, tóm tắt, chữ in trên khung hình video và cấu trúc lập luận)"}
"""

[THÔNG TIN CLIP TIKTOK ĐANG SOI]
- Tài khoản: ${match.authorNickName ? `${match.authorNickName} (${match.authorHandle ?? ""})` : match.authorHandle ?? "Không rõ"}
- Ngày đăng TikTok: ${match.createTimeISO?.slice(0, 10) ?? "Không rõ"}
- Caption TikTok: ${(extracted && "caption" in extracted ? extracted.caption : "") || match.title}

[PHÂN LOẠI BẮT BUỘC — verdict]
- "EXACT_REUP" (score 90-100): Giọng nói / lời thoại HOẶC chữ tiêu đề in trên khung hình video (kèm chữ Part 1/Part 2/Part 3 hoặc câu mở đầu khớp sát) trùng trực tiếp với video YouTube gốc, kể cả đã cắt ghép/tua nhẹ hoặc YouTube đổi tiêu đề A/B test (VD: YouTube "why was vegeta forgiven, but sasuke wasn't?" còn chữ trên clip TikTok ghi "This Is Why Fans Forgave Vegeta But Hated Sasuke | Part 2").
- "SCRIPT_COPY" (score 70-89): Người làm TikTok tự thu giọng lại (hoặc dịch sang ngôn ngữ khác) nhưng sao chép sát kịch bản, ví dụ, lập luận chi tiết từ video YouTube gốc.
- "SAME_TOPIC_ONLY" (score 40-69): Cùng chủ đề/nhân vật chung chung (VD chỉ bàn riêng về 1 nhân vật hoặc tự bình luận góc nhìn cá nhân) và không cắt ghép từ video gốc (hoặc là clip cũ đăng trước YouTube).
- "UNRELATED" (score 0-35): Nội dung thực tế trong clip TikTok hoàn toàn khác video YouTube gốc.

Trả về JSON gồm:
- verdict: "EXACT_REUP" | "SCRIPT_COPY" | "SAME_TOPIC_ONLY" | "UNRELATED"
- score: số nguyên 0-100
- matchedQuote: trích dẫn 1 câu thoại hoặc dòng chữ in trên video trùng khớp tiêu biểu (tối đa 160 ký tự) nếu có, nếu không trùng thì để chuỗi rỗng ""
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
    if (effectiveSubtitle) {
      const prompt = `${sharedInstructions}

[PHỤ ĐỀ (TRANSCRIPT) TRÍCH TỪ CLIP TIKTOK]
"""
${effectiveSubtitle.slice(0, 5000)}
"""${coverInline ? "\n\n(Đính kèm ảnh bìa thumbnail của clip TikTok — hãy ĐỌC KỸ cả dòng chữ tiêu đề/Part in trên ảnh bìa!)" : ""}`;

      const contents = coverInline
        ? [{ inlineData: coverInline }, prompt]
        : prompt;

      const res = await callWithModelFallback(ai, (model) =>
        ai.models.generateContent({
          model,
          contents,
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
        tikTokExcerpt: data.tikTokExcerpt?.trim() || effectiveSubtitle.slice(0, 140),
        explanation: data.explanation?.trim() || "Đã đối chiếu phụ đề TikTok với nội dung YouTube.",
      };
    }

    // Fallback Multimodal 1: gửi file video/audio nhẹ (<= 10MB video hoặc MP3 nén ~700KB + ảnh bìa OCR) cho Gemini vừa nghe lời thoại vừa đọc chữ trên khung hình
    if (extracted?.method === "audio_gemini") {
      try {
        const fileBuf = fs.readFileSync(extracted.mediaPath);
        const base64Data = fileBuf.toString("base64");

        const isAudioOnly = extracted.mimeType.startsWith("audio/");
        const prompt = `${sharedInstructions}

${
  isAudioOnly
    ? "Hãy NGHE kỹ lời thoại trong file âm thanh TikTok đính kèm" +
      (coverInline ? " VÀ ĐỌC KỸ chữ tiêu đề/Part in trên ảnh bìa khung hình đính kèm" : "") +
      " rồi đối chiếu trực tiếp với video YouTube gốc ở trên!"
    : "Hãy NGHE kỹ lời thoại VÀ ĐỌC KỸ chữ in trên khung hình video trong file media TikTok đính kèm rồi đối chiếu trực tiếp với video YouTube gốc ở trên!"
}`;

        const parts: Array<{ inlineData: { mimeType: string; data: string } } | string> = [
          {
            inlineData: {
              mimeType: extracted.mimeType,
              data: base64Data,
            },
          },
        ];
        if (isAudioOnly && coverInline) {
          parts.push({ inlineData: coverInline });
        }
        parts.push(prompt);

        const res = await callWithModelFallback(
          ai,
          (model) =>
            ai.models.generateContent({
              model,
              contents: parts,
              config: {
                temperature: 0.1,
                responseMimeType: "application/json",
                responseSchema,
              },
            }),
          { timeoutMs: 32_000, maxModels: 2 }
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
          explanation:
            data.explanation?.trim() ||
            "Gemini đã xem/nghe trực tiếp clip TikTok và đối chiếu với YouTube gốc.",
        };
      } finally {
        cleanupTikTokTempDir(extracted.tempDir);
      }
    }

    // Fallback Multimodal 2: chỉ có ảnh bìa thumbnail (coverUrl) -> đọc chữ tiêu đề/Part in trên video (OCR)!
    const prompt = `${sharedInstructions}

Không tải được file âm thanh của clip này, nhưng có ảnh bìa khung hình TikTok đính kèm. Hãy ĐỌC KỸ toàn bộ chữ tiêu đề / Part 1 / Part 2 / phụ đề in trên khung hình để nhận diện xem đây có phải clip reup/cắt part từ video YouTube gốc hay không!`;

    const res = await callWithModelFallback(
      ai,
      (model) =>
        ai.models.generateContent({
          model,
          contents: [
            {
              inlineData: coverInline!,
            },
            prompt,
          ],
          config: {
            temperature: 0.1,
            responseMimeType: "application/json",
            responseSchema,
          },
        }),
      { timeoutMs: 18_000, maxModels: 2 }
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
      explanation: data.explanation?.trim() || "Gemini đã đọc chữ in trên khung hình bìa clip TikTok.",
    };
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
 * Soi sâu 2 Vòng "Nhanh trước -> Nặng sau" + Dừng sớm (Early-Stop):
 * - Bỏ qua clip cũ hơn YouTube (đăng trước YouTube chắc chắn không phải reup trực tiếp).
 * - Vòng 1 siêu tốc (~1.5s, song song cả Top 5): đọc ảnh bìa OCR (coverUrl) + phụ đề Apify -> tóm ngay đa số reup!
 * - Early-Stop: Nếu Vòng 1 đã bắt dính >= 1 clip EXACT_REUP -> DỪNG NGAY không tải video .mp4 nặng!
 * - Vòng 2 (tối đa 2 clip nghi ngờ cao nhất chưa rõ ở Vòng 1): mới tải video/audio nhẹ bằng yt-dlp để nghe giọng.
 */
export async function deepVerifyTopTikTokMatches(
  apiKey: string,
  youtube: YouTubeMetadata,
  summaryVi: string,
  matches: VerifiedTikTokMatch[],
  topN = 5,
  onProgress?: (msg: string) => void
): Promise<{
  matches: VerifiedTikTokMatch[];
  overallStatus: OverallStatus;
  statusReason: string;
}> {
  const step4Deadline = Date.now() + 55_000;
  const runClipWithBudget = async (
    item: VerifiedTikTokMatch,
    fastOnly: boolean,
    maxClipMs: number
  ): Promise<DeepVerifyResult> => {
    const remaining = step4Deadline - Date.now();
    if (remaining <= 1500) {
      return {
        verdict: "FAILED",
        method: "failed",
        score: item.matchScore,
        explanation: "Hết thời gian chờ Bước 4/4 — tự bỏ qua clip chậm để tránh treo tool.",
      };
    }
    const budget = Math.min(maxClipMs, remaining);
    try {
      return await withTimeout(
        deepVerifySingleMatch(ai, youtube, summaryVi, item, { fastOnly }),
        budget,
        `Soi clip ${item.authorHandle || item.url.slice(-12)}`
      );
    } catch {
      return {
        verdict: "FAILED",
        method: "failed",
        score: item.matchScore,
        explanation: `Quá thời gian soi clip (${Math.round(budget / 1000)}s) — tự bỏ qua để tránh đứng.`,
      };
    }
  };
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

  // Chọn tối đa topN clip /video/ nghi ngờ nhất (BỎ QUA clip cũ hơn YouTube; tối đa 2 clip / 1 kênh)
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

  const applyVerdict = (item: VerifiedTikTokMatch, dv: DeepVerifyResult) => {
    item.deepVerify = dv;
    if (dv.verdict === "EXACT_REUP") {
      item.matchScore = Math.max(92, dv.score);
      item.confidence = "HIGH";
      if (!item.isOfficialAccount) item.isLikelyDirectReup = true;
    } else if (dv.verdict === "SCRIPT_COPY") {
      item.matchScore = Math.max(78, dv.score);
      item.confidence = "HIGH";
      if (!item.isOfficialAccount) item.isLikelyDirectReup = true;
    } else if (dv.verdict === "SAME_TOPIC_ONLY") {
      item.matchScore = Math.min(64, Math.max(42, dv.score));
      item.confidence = "MEDIUM";
      item.isLikelyDirectReup = false;
    } else if (dv.verdict === "UNRELATED") {
      item.matchScore = Math.min(30, dv.score);
      item.confidence = "LOW";
      item.isLikelyDirectReup = false;
    }
  };

  // VÒNG 1 SIÊU TỐC (~1.5s): Chỉ chạy nhanh với các clip ĐÃ CÓ sẵn ảnh bìa (coverUrl) hoặc phụ đề Apify (subtitleUrl)
  // (Tránh gắn nhãn FAILED giả lên các clip từ Serper vốn không có coverUrl trước khi Vòng 2 trích xuất thực sự!)
  const priorScores = new Map<number, number>();
  for (const idx of targetIndices) {
    priorScores.set(idx, updated[idx].matchScore);
  }

  const stage1Indices = targetIndices.filter((idx) => {
    const item = updated[idx];
    return Boolean(item.coverUrl || item.subtitleUrl);
  });

  if (stage1Indices.length > 0) {
    let stage1Done = 0;
    await Promise.all(
      stage1Indices.map(async (idx) => {
        const item = updated[idx];
        const dv = await runClipWithBudget(item, true, 22_000);
        applyVerdict(item, dv);
        stage1Done++;
        onProgress?.(
          `Bước 4/4: Đã soi OCR ảnh bìa ${stage1Done}/${stage1Indices.length} clip nghi ngờ...`
        );
      })
    );
  }

  // EARLY-STOP: Nếu Vòng 1 đã bắt dính ít nhất 1 clip EXACT_REUP -> dừng ngay, không tải media nặng nữa!
  const foundExactInStage1 = targetIndices.some(
    (idx) => updated[idx].deepVerify?.verdict === "EXACT_REUP"
  );

  if (!foundExactInStage1 && Date.now() < step4Deadline - 3000) {
    // VÒNG 2: Tải phụ đề / audio nhẹ (hoặc nén MP3 + ảnh bìa) cho các clip chưa soi được ở Vòng 1.
    const stage2Candidates = targetIndices.filter((idx) => {
      const item = updated[idx];
      const v = item.deepVerify?.verdict;
      if (v === "EXACT_REUP" || v === "SCRIPT_COPY" || v === "UNRELATED") return false;
      if (item.deepVerify?.method === "subtitle") return false;
      if (!v) return true; // Chưa chạy Vòng 1 (VD kết quả từ Serper)
      const prior = priorScores.get(idx) ?? 0;
      return v === "FAILED" || prior >= 75 || Boolean(item.isRecentReupTrack);
    });

    const stage2Limit = stage1Indices.length === 0 ? topN : 3;
    const stage2Indices = stage2Candidates.slice(0, stage2Limit);

    if (stage2Indices.length > 0) {
      onProgress?.(
        `Bước 4/4: Đang tải & nghe audio ${stage2Indices.length} clip chưa rõ ở Vòng 1...`
      );
      const CONCURRENCY = 3;
      let cursor = 0;
      let stage2Done = 0;
      const workers = Array.from({ length: Math.min(CONCURRENCY, stage2Indices.length) }, async () => {
        while (cursor < stage2Indices.length && Date.now() < step4Deadline - 2000) {
          const idx = stage2Indices[cursor++];
          const item = updated[idx];
          const dv = await runClipWithBudget(item, false, 34_000);
          if (dv.verdict !== "FAILED" || !item.deepVerify || item.deepVerify.verdict === "FAILED") {
            applyVerdict(item, dv);
          }
          stage2Done++;
          onProgress?.(
            `Bước 4/4: Đã đối chiếu sâu audio ${stage2Done}/${stage2Indices.length} clip...`
          );
        }
      });
      await Promise.all(workers);
    }
  }

  // Chống lỗi các clip CHƯA soi sâu (đứng sau Top N) vẫn giữ nhãn REUP TRỰC TIẾP 88% nổi đè lên các clip đã soi sâu!
  // Nếu chưa qua soi sâu mà cũng không chứng minh được là đăng sau YouTube / luồng recent -> hạ về MEDIUM tham khảo.
  for (const m of updated) {
    if (!m.deepVerify && m.isLikelyDirectReup && m.isPostedAfterYouTube !== true && !m.isRecentReupTrack) {
      m.isLikelyDirectReup = false;
      m.matchScore = Math.min(m.matchScore, 68);
      m.confidence = "MEDIUM";
    }
  }

  // Sắp xếp lại: Chính chủ -> EXACT_REUP -> SCRIPT_COPY -> Nghi reup mới chưa soi -> Đã soi SAME_TOPIC_ONLY -> Còn lại -> UNRELATED xuống cuối
  const rankVerdict = (m: VerifiedTikTokMatch): number => {
    if (m.isOfficialAccount) return 7;
    if (m.deepVerify?.verdict === "EXACT_REUP") return 6;
    if (m.deepVerify?.verdict === "SCRIPT_COPY") return 5;
    if (m.isLikelyDirectReup && (m.isPostedAfterYouTube === true || m.isRecentReupTrack)) return 4;
    if (m.deepVerify?.verdict === "SAME_TOPIC_ONLY") return 3;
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
