import { searchTikTokWithApify } from "@/lib/apify";
import { getCachedCheck, saveCheckResult } from "@/lib/db";
import { getRuntimeConfig } from "@/lib/env";
import {
  analyzeYouTubeVideo,
  deepVerifyTopTikTokMatches,
  searchTikTokWithGeminiGrounding,
  verifyTikTokMatches,
} from "@/lib/gemini";
import { searchTikTokWithSerper } from "@/lib/serper";
import type { CheckResult, RawTikTokCandidate, SearchMode, StreamEvent } from "@/lib/types";
import { extractYouTubeData, parseBatchYouTubeInputs } from "@/lib/youtube";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface CheckRequestBody {
  rawInput?: string;
  urls?: string[];
  forceRecheck?: boolean;
}

function mergeCandidates(
  primary: RawTikTokCandidate[],
  secondary: RawTikTokCandidate[]
): RawTikTokCandidate[] {
  const byUrl = new Map<string, RawTikTokCandidate>();
  for (const item of primary) {
    byUrl.set(item.url, item);
  }
  for (const item of secondary) {
    if (!byUrl.has(item.url)) {
      byUrl.set(item.url, item);
    }
  }
  return Array.from(byUrl.values()).slice(0, 35);
}

export async function POST(req: Request) {
  let body: CheckRequestBody;
  try {
    body = (await req.json()) as CheckRequestBody;
  } catch {
    return new Response(JSON.stringify({ error: "JSON request không hợp lệ." }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const combinedText =
    typeof body.rawInput === "string"
      ? body.rawInput
      : Array.isArray(body.urls)
        ? body.urls.join("\n")
        : "";

  const parsedItems = parseBatchYouTubeInputs(combinedText);
  if (parsedItems.length === 0) {
    return new Response(JSON.stringify({ error: "Vui lòng dán ít nhất 1 link YouTube hợp lệ." }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const forceRecheck = Boolean(body.forceRecheck);
  const config = getRuntimeConfig();

  const encoder = new TextEncoder();

  const stream = new ReadableStream({
    async start(controller) {
      const send = (event: StreamEvent) => {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      };

      send({
        type: "batch_start",
        total: parsedItems.length,
        items: parsedItems.map((item, index) => ({
          index,
          input: item.raw,
          videoId: item.videoId,
        })),
      });

      let succeeded = 0;
      let failed = 0;

      for (let i = 0; i < parsedItems.length; i++) {
        const item = parsedItems[i];
        if (!item.videoId || !item.canonicalUrl) {
          failed++;
          send({
            type: "item_error",
            index: i,
            input: item.raw,
            videoId: null,
            error: `Không nhận diện được link YouTube hợp lệ: "${item.raw}"`,
          });
          continue;
        }

        const videoId = item.videoId;

        try {
          // Bước 0: Kiểm tra SQLite Cache nếu không bật forceRecheck
          if (config.useCache && !forceRecheck) {
            send({
              type: "item_progress",
              index: i,
              videoId,
              step: "cache",
              message: "Đang kiểm tra lịch sử local...",
            });
            const cached = getCachedCheck(videoId);
            if (cached) {
              succeeded++;
              send({
                type: "item_complete",
                index: i,
                result: { ...cached, fromCache: true },
              });
              continue;
            }
          }

          if (!config.geminiApiKey) {
            throw new Error(
              "Chưa có GEMINI_API_KEY. Hãy bấm nút 'Cài đặt (Settings)' ở góc phải để nhập key."
            );
          }

          // Bước 1: Lấy metadata + transcript YouTube (không cần YouTube API key)
          send({
            type: "item_progress",
            index: i,
            videoId,
            step: "youtube",
            message: "Bước 1/3: Đang trích xuất dữ liệu & transcript YouTube (yt-dlp)...",
          });
          const youtube = await extractYouTubeData(videoId);

          // Bước 2: Gemini AI phân tích 4 lớp từ khóa + Đèn Giao Thông
          send({
            type: "item_progress",
            index: i,
            videoId,
            step: "gemini_analyze",
            message: "Bước 2/3: Gemini đang sinh 4 lớp từ khóa lách & chấm Đèn Giao Thông...",
          });
          const analysis = await analyzeYouTubeVideo(config.geminiApiKey, youtube);

          // Bước 3a: Xác định công cụ tìm kiếm khả dụng theo cấu hình thực tế
          const hasApify = config.apifyApiTokens.length > 0;
          const hasSerper = Boolean(config.serperApiKey);

          let effectiveSearchMode: SearchMode = config.searchMode;
          if (effectiveSearchMode === "apify_serper") {
            if (!hasApify && hasSerper) effectiveSearchMode = "serper";
            else if (hasApify && !hasSerper) effectiveSearchMode = "apify";
            else if (!hasApify && !hasSerper) effectiveSearchMode = "gemini_grounding";
          } else if (effectiveSearchMode === "apify" && !hasApify) {
            effectiveSearchMode = hasSerper ? "serper" : "gemini_grounding";
          } else if (effectiveSearchMode === "serper" && !hasSerper) {
            effectiveSearchMode = hasApify ? "apify" : "gemini_grounding";
          }

          const searchProgressMsg: Record<SearchMode, string> = {
            apify: "Bước 3/3: Đang quét trực tiếp bên trong TikTok qua Apify (có thể mất 10–30s)...",
            apify_serper: "Bước 3/3: Đang quét song song bên trong TikTok (Apify) + Google (Serper)...",
            serper: "Bước 3/3: Đang quét site:tiktok.com qua Serper.dev (4 lớp từ khóa)...",
            gemini_grounding: "Bước 3/3: Đang quét site:tiktok.com qua Gemini Google Search Grounding...",
          };

          send({
            type: "item_progress",
            index: i,
            videoId,
            step: "search",
            message: searchProgressMsg[effectiveSearchMode],
          });

          let candidates: RawTikTokCandidate[] = [];
          let queriesExecuted = 0;
          let earlyExited = false;
          let fallbackNotice = "";

          if (effectiveSearchMode === "apify") {
            try {
              const apifyRes = await searchTikTokWithApify(
                config.apifyApiTokens,
                analysis.keywords,
                youtube
              );
              candidates = apifyRes.candidates;
              queriesExecuted = apifyRes.queriesExecuted;
              if (apifyRes.totalKeys > 1) {
                fallbackNotice = ` [Apify Key #${apifyRes.usedKeySlot}/${apifyRes.totalKeys}]`;
              }
            } catch (apifyErr) {
              const apifyMsg = apifyErr instanceof Error ? apifyErr.message : String(apifyErr);
              const isApifyQuota =
                apifyMsg.includes("hết hạn mức") || apifyMsg.includes("402") || apifyMsg.includes("403");
              if (!isApifyQuota) {
                throw apifyErr;
              }
              // Tự động dự phòng sang Serper (nếu có) hoặc Gemini Grounding khi Apify hết credit miễn phí!
              if (hasSerper) {
                effectiveSearchMode = "serper";
                fallbackNotice = " [Apify hết hạn mức — đã tự chuyển sang Serper Google]";
                send({
                  type: "item_progress",
                  index: i,
                  videoId,
                  step: "search",
                  message: "Apify hết hạn mức miễn phí — đang tự động chuyển sang quét qua Serper.dev...",
                });
                const serperRes = await searchTikTokWithSerper(
                  config.serperApiKey,
                  analysis.keywords,
                  youtube,
                  { earlyExit: config.earlyExit }
                );
                candidates = serperRes.candidates;
                queriesExecuted = serperRes.queriesExecuted;
                earlyExited = serperRes.earlyExited;
              } else {
                effectiveSearchMode = "gemini_grounding";
                fallbackNotice = " [Apify hết hạn mức — đã tự chuyển sang Gemini Search]";
                send({
                  type: "item_progress",
                  index: i,
                  videoId,
                  step: "search",
                  message: "Apify hết hạn mức miễn phí — đang tự động chuyển sang Gemini Google Search...",
                });
                const groundRes = await searchTikTokWithGeminiGrounding(
                  config.geminiApiKey,
                  analysis.keywords,
                  youtube
                );
                candidates = groundRes.candidates;
                queriesExecuted = groundRes.queriesExecuted;
              }
            }
          } else if (effectiveSearchMode === "apify_serper") {
            const [apifySettled, serperSettled] = await Promise.allSettled([
              searchTikTokWithApify(config.apifyApiTokens, analysis.keywords, youtube),
              searchTikTokWithSerper(config.serperApiKey, analysis.keywords, youtube, {
                earlyExit: config.earlyExit,
              }),
            ]);

            if (apifySettled.status === "rejected" && serperSettled.status === "rejected") {
              throw new Error(
                `Cả Apify và Serper đều lỗi. Apify: ${String(apifySettled.reason)} | Serper: ${String(serperSettled.reason)}`
              );
            }

            const apifyCandidates =
              apifySettled.status === "fulfilled" ? apifySettled.value.candidates : [];
            const serperCandidates =
              serperSettled.status === "fulfilled" ? serperSettled.value.candidates : [];

            candidates = mergeCandidates(apifyCandidates, serperCandidates);
            queriesExecuted =
              (apifySettled.status === "fulfilled" ? apifySettled.value.queriesExecuted : 0) +
              (serperSettled.status === "fulfilled" ? serperSettled.value.queriesExecuted : 0);
            earlyExited =
              serperSettled.status === "fulfilled" ? serperSettled.value.earlyExited : false;
          } else if (effectiveSearchMode === "serper") {
            const serperRes = await searchTikTokWithSerper(
              config.serperApiKey,
              analysis.keywords,
              youtube,
              { earlyExit: config.earlyExit }
            );
            candidates = serperRes.candidates;
            queriesExecuted = serperRes.queriesExecuted;
            earlyExited = serperRes.earlyExited;
          } else {
            const groundRes = await searchTikTokWithGeminiGrounding(
              config.geminiApiKey,
              analysis.keywords,
              youtube
            );
            candidates = groundRes.candidates;
            queriesExecuted = groundRes.queriesExecuted;
          }

          // Bước 3b: AI đối chiếu lọc clip trùng tên ngẫu nhiên
          if (candidates.length > 0) {
            send({
              type: "item_progress",
              index: i,
              videoId,
              step: "gemini_verify",
              message: `Đang dùng Gemini đối chiếu ${candidates.length} kết quả TikTok để lọc trùng giả...`,
            });
          }

          let verified = await verifyTikTokMatches(
            config.geminiApiKey,
            youtube,
            analysis.summaryVi,
            candidates
          );

          // Bước 4: Tự động soi sâu Transcript / Audio / Cover OCR của Top 8 clip TikTok nghi ngờ nhất
          const videoMatchesCount = verified.matches.filter((m) =>
            m.url.includes("/video/")
          ).length;
          if (videoMatchesCount > 0) {
            const topCount = Math.min(8, videoMatchesCount);
            send({
              type: "item_progress",
              index: i,
              videoId,
              step: "deep_verify",
              message: `Bước 4/4: Đang soi sâu Transcript, Audio & chữ trên video của Top ${topCount} clip TikTok nghi ngờ nhất...`,
            });
            verified = await deepVerifyTopTikTokMatches(
              config.geminiApiKey,
              youtube,
              analysis.summaryVi,
              verified.matches,
              8
            );
          }

          // Lưu SQLite
          send({
            type: "item_progress",
            index: i,
            videoId,
            step: "saving",
            message: "Đang lưu kết quả vào lịch sử local...",
          });

          const finalResult: CheckResult = {
            videoId,
            url: youtube.url,
            checkedAt: new Date().toISOString(),
            fromCache: false,
            searchModeUsed: effectiveSearchMode,
            queriesExecuted,
            earlyExited,
            youtube,
            summaryVi: analysis.summaryVi,
            keywords: analysis.keywords,
            trafficLight: analysis.trafficLight,
            overallStatus: verified.overallStatus,
            statusReason: `${verified.statusReason}${fallbackNotice}`,
            matches: verified.matches,
            rawCandidateCount: candidates.length,
          };

          saveCheckResult(finalResult);
          succeeded++;

          send({
            type: "item_complete",
            index: i,
            result: finalResult,
          });
        } catch (err) {
          failed++;
          const msg = err instanceof Error ? err.message : "Đã xảy ra lỗi không xác định.";
          send({
            type: "item_error",
            index: i,
            input: item.raw,
            videoId,
            error: msg,
          });
        }
      }

      send({
        type: "batch_done",
        succeeded,
        failed,
      });

      controller.close();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    },
  });
}
