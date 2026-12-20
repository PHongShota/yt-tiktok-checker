import {
  searchTikTokWithApify,
  startApifyExactTitlePrefetch,
  type ApifyPrefetchResult,
} from "@/lib/apify";
import { getCachedCheck, saveCheckResult } from "@/lib/db";
import { getRuntimeConfig } from "@/lib/env";
import {
  analyzeYouTubeVideo,
  deepVerifyTopTikTokMatches,
  MIN_RECOGNITION_SCORE,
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
  return Array.from(byUrl.values()).slice(0, 22);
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

      const processItem = async (i: number) => {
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
          return;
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
              return;
            }
          }

          if (!config.geminiApiKey) {
            throw new Error(
              "Chưa có GEMINI_API_KEY. Hãy bấm nút 'Cài đặt (Settings)' ở góc phải để nhập key."
            );
          }

          // Bước 1: Lấy metadata + transcript YouTube (siêu tốc qua Node fetch nếu có YOUTUBE_API_KEY)
          send({
            type: "item_progress",
            index: i,
            videoId,
            step: "youtube",
            message: "Bước 1/4: Đang trích xuất dữ liệu & transcript YouTube...",
          });
          const youtube = await extractYouTubeData(videoId);

          // Xác định chế độ tìm kiếm ngay sau Bước 1 để bắn song song Apify Luồng 1 cùng lúc với Gemini!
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

          // Bước 2 + Prefetch Apify Luồng 1 CHẠY SONG SONG! (Giảm 3–5 giây chờ nối đuôi)
          let prefetchedTrack1Promise: Promise<ApifyPrefetchResult | null> | null = null;
          if (effectiveSearchMode === "apify" || effectiveSearchMode === "apify_serper") {
            prefetchedTrack1Promise = startApifyExactTitlePrefetch(
              config.apifyApiTokens,
              youtube
            );
          }

          send({
            type: "item_progress",
            index: i,
            videoId,
            step: "gemini_analyze",
            message:
              prefetchedTrack1Promise
                ? "Bước 2/4: Đang chạy song song Gemini phân tích từ khóa + Apify quét TikTok..."
                : "Bước 2/4: Gemini đang sinh 4 lớp từ khóa lách & chấm Đèn Giao Thông...",
          });
          const analysis = await analyzeYouTubeVideo(config.geminiApiKey, youtube);

          const searchProgressMsg: Record<SearchMode, string> = {
            apify: "Bước 3/4: Đang hoàn tất quét TikTok qua Apify (2 luồng song song)...",
            apify_serper: "Bước 3/4: Đang quét song song bên trong TikTok (Apify) + Google (Serper)...",
            serper: "Bước 3/4: Đang quét site:tiktok.com qua Serper.dev (4 lớp từ khóa)...",
            gemini_grounding: "Bước 3/4: Đang quét site:tiktok.com qua Gemini Google Search Grounding...",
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
                youtube,
                prefetchedTrack1Promise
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
              searchTikTokWithApify(
                config.apifyApiTokens,
                analysis.keywords,
                youtube,
                prefetchedTrack1Promise
              ),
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
              message: `Đang lọc nhanh ${candidates.length} kết quả TikTok bằng Gemini...`,
            });
          }

          const initialVerified = await verifyTikTokMatches(
            config.geminiApiKey,
            youtube,
            analysis.summaryVi,
            candidates,
            analysis.keywords.characters ?? []
          );
          let verified: {
            matches: typeof initialVerified.matches;
            overallStatus: typeof initialVerified.overallStatus;
            statusReason: string;
          } = initialVerified;

          // Bước 4: CHỈ soi sâu OCR ảnh bìa & đối chiếu cho clip đạt độ nhận diện >= 60% (tiết kiệm token!)
          const deepEligibleCount = verified.matches.filter(
            (m) =>
              m.url.includes("/video/") &&
              (m.matchScore >= MIN_RECOGNITION_SCORE || m.isOfficialAccount) &&
              (m.isPostedAfterYouTube !== false || m.isOfficialAccount)
          ).length;
          if (deepEligibleCount > 0) {
            const topCount = Math.min(5, deepEligibleCount);
            send({
              type: "item_progress",
              index: i,
              videoId,
              step: "deep_verify",
              message: `Bước 4/4: Đang quét OCR ảnh bìa (lọc form reup & loại người thật nói trực tiếp) cho Top ${topCount} clip ≥${MIN_RECOGNITION_SCORE}%...`,
            });
            verified = await deepVerifyTopTikTokMatches(
              config.geminiApiKey,
              youtube,
              analysis.summaryVi,
              verified.matches,
              5,
              {
                characters: analysis.keywords.characters ?? [],
                priorSkippedBelow60: initialVerified.skippedBelowThresholdCount,
              }
            );
          } else if (candidates.length > 0) {
            send({
              type: "item_progress",
              index: i,
              videoId,
              step: "deep_verify",
              message: `Độ nhận diện đều dưới ${MIN_RECOGNITION_SCORE}% — bỏ qua soi sâu OCR/Audio để tiết kiệm token.`,
            });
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
      };

      // Chạy song song tối đa 2 video cùng lúc khi dán nhiều link (nhanh gấp 2x, vẫn êm trên RAM 512MB Render Free)
      const BATCH_CONCURRENCY = 2;
      let nextIdx = 0;
      const batchWorkers = Array.from(
        { length: Math.min(BATCH_CONCURRENCY, parsedItems.length) },
        async () => {
          while (nextIdx < parsedItems.length) {
            const currentIdx = nextIdx++;
            await processItem(currentIdx);
          }
        }
      );
      await Promise.all(batchWorkers);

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
