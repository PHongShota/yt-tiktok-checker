"use client";

import {
  AlertTriangle,
  AudioLines,
  BadgeCheck,
  Calendar,
  Captions,
  ExternalLink,
  Eye,
  Flame,
  Heart,
  Quote,
  ScanText,
  SearchX,
} from "lucide-react";
import type { VerifiedTikTokMatch } from "@/lib/types";

function formatShortViews(views?: number): string | null {
  if (typeof views !== "number" || views < 0) return null;
  if (views >= 1_000_000) return `${(views / 1_000_000).toFixed(1)}M views`;
  if (views >= 1_000) return `${(views / 1_000).toFixed(1)}K views`;
  return `${views} views`;
}

interface TikTokMatchesListProps {
  matches: VerifiedTikTokMatch[];
  rawCandidateCount: number;
}

export function TikTokMatchesList({ matches, rawCandidateCount }: TikTokMatchesListProps) {
  if (matches.length === 0) {
    return (
      <div className="rounded-xl border border-dashed border-zinc-800 bg-zinc-950/60 p-4 text-center">
        <SearchX className="mx-auto mb-1.5 h-6 w-6 text-zinc-500" />
        <p className="text-sm font-medium text-zinc-300">
          Không tìm thấy clip TikTok nào trùng nội dung
        </p>
        <p className="mt-0.5 text-xs text-zinc-500">
          {rawCandidateCount > 0
            ? `Đã quét ${rawCandidateCount} link TikTok nhưng không thấy clip nào trùng nội dung (đã tự bỏ qua clip người thật nói trực tiếp). Bạn vẫn có thể bấm "Check nóng trên TikTok" ở bảng từ khóa bên dưới.`
            : "Chưa tìm thấy clip TikTok nào khớp 4 lớp từ khóa (kèm tên nhân vật). Hãy kiểm tra nhanh bằng nút 'Check nóng trên TikTok' bên dưới."}
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-2.5">
      <div className="flex items-center justify-between">
        <h4 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-zinc-300">
          <Flame className="h-3.5 w-3.5 text-amber-400" />
          Clip TikTok tìm thấy ({matches.length})
        </h4>
        <span className="text-[11px] text-zinc-500">
          Đã đối chiếu OCR hình ảnh &amp; nghe Audio TikTok (bỏ qua người thật nói trực tiếp)
        </span>
      </div>

      <div className="space-y-2">
        {matches.map((match, idx) => {
          const isHigh = match.confidence === "HIGH";
          return (
            <div
              key={`${match.url}-${idx}`}
              className={`group rounded-xl border p-3 transition ${
                match.isOfficialAccount
                  ? "border-violet-500/40 bg-violet-500/5 hover:border-violet-400/60"
                  : match.isLikelyDirectReup
                    ? "border-rose-500/70 bg-rose-500/10 shadow-md shadow-rose-500/10 hover:border-rose-400"
                    : isHigh
                      ? "border-rose-500/35 bg-rose-500/5 hover:border-rose-400/60"
                      : "border-amber-500/30 bg-amber-500/5 hover:border-amber-400/50"
              }`}
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-xs font-semibold text-zinc-100">
                      {match.authorNickName &&
                      match.authorHandle &&
                      match.authorNickName.toLowerCase() !== match.authorHandle.slice(1).toLowerCase()
                        ? `${match.authorNickName} (${match.authorHandle})`
                        : match.authorHandle ?? match.authorNickName ?? "TikTok Creator"}
                    </span>
                    {match.isOfficialAccount && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-violet-500/20 px-2 py-0.5 text-[10px] font-semibold text-violet-300">
                        <BadgeCheck className="h-3 w-3" />
                        Chính chủ
                      </span>
                    )}
                    {match.isLikelyDirectReup && (
                      <span className="inline-flex items-center gap-1 rounded-full border border-rose-500/60 bg-rose-500/25 px-2 py-0.5 text-[10px] font-bold tracking-wide text-rose-200">
                        <AlertTriangle className="h-3 w-3" />
                        REUP TRỰC TIẾP
                      </span>
                    )}
                    {match.isPostedAfterYouTube === false && !match.isOfficialAccount && (
                      <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] text-zinc-400">
                        Cũ hơn YouTube
                      </span>
                    )}
                    <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] text-zinc-400">
                      Lớp {match.matchedLayer}
                    </span>
                    {match.source === "apify" && (
                      <span className="rounded bg-pink-500/15 px-1.5 py-0.5 text-[10px] font-medium text-pink-300">
                        TikTok trực tiếp
                      </span>
                    )}
                    {formatShortViews(match.playCount) && (
                      <span className="inline-flex items-center gap-1 text-[11px] font-medium text-zinc-300">
                        <Eye className="h-3 w-3 text-zinc-500" />
                        {formatShortViews(match.playCount)}
                      </span>
                    )}
                    {typeof match.diggCount === "number" && (
                      <span className="inline-flex items-center gap-1 text-[11px] text-zinc-400">
                        <Heart className="h-3 w-3 text-pink-400/70" />
                        {match.diggCount.toLocaleString("en-US")}
                      </span>
                    )}
                    {match.createTimeISO && (
                      <span className="inline-flex items-center gap-1 text-[11px] text-zinc-400">
                        <Calendar className="h-3 w-3 text-zinc-500" />
                        {match.createTimeISO.slice(0, 10)}
                      </span>
                    )}
                  </div>

                  <a
                    href={match.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="mt-1 block truncate text-sm font-medium text-zinc-100 hover:text-emerald-300 hover:underline"
                    title={match.title}
                  >
                    {match.title}
                  </a>

                  <p className="mt-1 text-xs text-zinc-400">{match.reason}</p>

                  {/* Kết quả Soi sâu Transcript / Audio (Top 5) */}
                  {match.deepVerify && (
                    <div
                      className={`mt-2.5 rounded-lg border px-3 py-2 text-xs ${
                        match.deepVerify.verdict === "EXACT_REUP"
                          ? "border-rose-500/60 bg-rose-950/50 text-rose-100"
                          : match.deepVerify.verdict === "SCRIPT_COPY"
                            ? "border-amber-500/50 bg-amber-950/40 text-amber-100"
                            : match.deepVerify.verdict === "SAME_TOPIC_ONLY"
                              ? "border-sky-500/35 bg-sky-950/30 text-sky-100"
                              : "border-zinc-800 bg-zinc-950/70 text-zinc-400"
                      }`}
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-bold">
                          {match.deepVerify.verdict === "EXACT_REUP"
                            ? "🎯 XÁC NHẬN: REUP NGUYÊN BẢN / CẮT PART"
                            : match.deepVerify.verdict === "SCRIPT_COPY"
                              ? "📝 XÁC NHẬN: XÀO LẠI KỊCH BẢN"
                              : match.deepVerify.verdict === "SAME_TOPIC_ONLY"
                                ? "💬 ĐÃ SOI: CHỈ CÙNG CHỦ ĐỀ (Tự làm khác nội dung)"
                                : match.deepVerify.verdict === "TALKING_HEAD_IGNORED"
                                  ? "🚫 BỎ QUA: NGƯỜI THẬT NÓI TRỰC TIẾP"
                                  : match.deepVerify.verdict === "UNRELATED"
                                    ? "✕ ĐÃ SOI: KHÁC NỘI DUNG"
                                    : "⚠️ Không đọc được ảnh bìa/phụ đề"}
                        </span>

                        {match.deepVerify.reupTemplateMatched && (
                          <span className="inline-flex items-center gap-1 rounded border border-rose-400/40 bg-rose-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-rose-200">
                            Form Reup chuẩn
                          </span>
                        )}

                        {match.deepVerify.method !== "failed" && (
                          <span className="inline-flex items-center gap-1 rounded bg-black/30 px-1.5 py-0.5 text-[10px] text-zinc-300">
                            {match.deepVerify.method === "ocr_gemini" ? (
                              <>
                                <ScanText className="h-3 w-3 text-cyan-400" />
                                Gemini OCR ảnh bìa
                              </>
                            ) : match.deepVerify.method === "subtitle" ? (
                              <>
                                <Captions className="h-3 w-3 text-emerald-400" />
                                Phụ đề TikTok + OCR
                              </>
                            ) : (
                              <>
                                <AudioLines className="h-3 w-3 text-pink-400" />
                                Gemini nghe Audio
                              </>
                            )}
                          </span>
                        )}
                      </div>

                      <p className="mt-1 text-[11px] leading-relaxed opacity-90">
                        {match.deepVerify.explanation}
                      </p>

                      {match.deepVerify.ocrText && (
                        <div className="mt-1.5 flex items-start gap-1.5 rounded bg-black/35 px-2 py-1 text-[11px] text-cyan-200">
                          <ScanText className="mt-0.5 h-3 w-3 shrink-0 text-cyan-400" />
                          <span>
                            <strong>OCR ảnh bìa:</strong> {match.deepVerify.ocrText}
                          </span>
                        </div>
                      )}

                      {match.deepVerify.matchedQuote && (
                        <div className="mt-1.5 flex items-start gap-1.5 rounded bg-black/30 px-2 py-1 text-[11px] italic text-zinc-200">
                          <Quote className="mt-0.5 h-3 w-3 shrink-0 text-emerald-400" />
                          <span>&ldquo;{match.deepVerify.matchedQuote}&rdquo;</span>
                        </div>
                      )}
                    </div>
                  )}
                </div>

                {/* Match Score & Open Link */}
                <div className="flex shrink-0 items-center gap-2.5">
                  <div className="text-right">
                    <div
                      className={`text-sm font-bold ${
                        isHigh ? "text-rose-400" : "text-amber-300"
                      }`}
                    >
                      {match.matchScore}%
                    </div>
                    <div className="h-1.5 w-16 overflow-hidden rounded-full bg-zinc-800">
                      <div
                        className={`h-full rounded-full ${
                          isHigh ? "bg-rose-500" : "bg-amber-400"
                        }`}
                        style={{ width: `${match.matchScore}%` }}
                      />
                    </div>
                  </div>

                  <a
                    href={match.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-xs font-medium text-zinc-200 transition hover:border-emerald-500 hover:bg-emerald-500/10 hover:text-emerald-300"
                  >
                    Mở clip
                    <ExternalLink className="h-3 w-3" />
                  </a>
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
