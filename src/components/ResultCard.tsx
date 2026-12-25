"use client";

import { useState } from "react";
import {
  AlertOctagon,
  AlertTriangle,
  BadgeCheck,
  Calendar,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Database,
  Eye,
  ExternalLink,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  User,
} from "lucide-react";
import type { CheckResult } from "@/lib/types";
import { KeywordLayersPanel } from "./KeywordLayersPanel";
import { TikTokMatchesList } from "./TikTokMatchesList";
import { TopCommentsPanel } from "./TopCommentsPanel";
import { VideoDownloadBar } from "./VideoDownloadBar";

interface ResultCardProps {
  result: CheckResult;
  isRunning: boolean;
  onRecheck: (url: string) => void;
}

function formatViews(views: number): string {
  if (!views) return "0";
  if (views >= 1_000_000) return `${(views / 1_000_000).toFixed(1)}M`;
  if (views >= 1_000) return `${(views / 1_000).toFixed(1)}K`;
  return String(views);
}

function formatDuration(sec: number): string {
  if (!sec || sec <= 0) return "";
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }
  return `${m}:${String(s).padStart(2, "0")}`;
}

export function ResultCard({ result, isRunning, onRecheck }: ResultCardProps) {
  const [showTranscript, setShowTranscript] = useState(false);

  const { youtube, trafficLight, overallStatus } = result;

  // Huy hiệu trạng thái nổi bật
  const statusConfig = {
    NOT_FOUND: {
      label: "CHƯA THẤY TRÙNG",
      classes: "border-emerald-500/50 bg-emerald-500/15 text-emerald-300",
      icon: CheckCircle2,
    },
    SUSPECTED_REUP: {
      label: "NGHI NGỜ ĐÃ CÓ NGƯỜI LÀM",
      classes: "border-rose-500/50 bg-rose-500/15 text-rose-300",
      icon: AlertTriangle,
    },
    OFFICIAL_TIKTOK: {
      label: "CHÍNH CHỦ CÓ TIKTOK",
      classes: "border-violet-500/50 bg-violet-500/15 text-violet-300",
      icon: BadgeCheck,
    },
  }[overallStatus];

  const StatusIcon = statusConfig.icon;

  // Huy hiệu Đèn Giao Thông
  const lightConfig = {
    RED: {
      badge: "ĐÈN ĐỎ",
      classes: "border-rose-500/60 bg-rose-500/20 text-rose-200",
      dot: "bg-rose-500 shadow-[0_0_8px_#f43f5e]",
      icon: AlertOctagon,
    },
    YELLOW: {
      badge: "ĐÈN VÀNG",
      classes: "border-amber-500/60 bg-amber-500/20 text-amber-200",
      dot: "bg-amber-400 shadow-[0_0_8px_#fbbf24]",
      icon: ShieldAlert,
    },
    GREEN: {
      badge: "ĐÈN XANH",
      classes: "border-emerald-500/50 bg-emerald-500/15 text-emerald-200",
      dot: "bg-emerald-400 shadow-[0_0_8px_#34d399]",
      icon: ShieldCheck,
    },
  }[trafficLight.level];

  const durationText = formatDuration(youtube.duration);
  const checkedDate = new Date(result.checkedAt).toLocaleString("vi-VN");

  return (
    <article className="overflow-hidden rounded-2xl border border-zinc-800 bg-zinc-900/80 shadow-xl">
      {/* Top Status Ribbon */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 bg-zinc-950/80 px-4 py-3">
        <div className="flex flex-wrap items-center gap-2">
          {/* Overall Status Badge */}
          <span
            className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1 text-xs font-bold tracking-wide ${statusConfig.classes}`}
          >
            <StatusIcon className="h-4 w-4" />
            [{statusConfig.label}]
          </span>

          {/* Traffic Light Badge */}
          <span
            className={`inline-flex items-center gap-2 rounded-lg border px-3 py-1 text-xs font-bold ${lightConfig.classes}`}
          >
            <span className={`h-2.5 w-2.5 rounded-full ${lightConfig.dot}`} />
            {lightConfig.badge}
          </span>

          {result.fromCache && (
            <span className="inline-flex items-center gap-1 rounded-md border border-zinc-700 bg-zinc-800/80 px-2 py-1 text-[11px] text-zinc-300">
              <Database className="h-3 w-3 text-cyan-400" />
              Từ Cache (0 API)
            </span>
          )}
        </div>

        <div className="flex items-center gap-2 text-[11px] text-zinc-400">
          <span>
            {result.searchModeUsed === "apify"
              ? "Apify TikTok"
              : result.searchModeUsed === "apify_serper"
                ? "Apify + Serper"
                : result.searchModeUsed === "serper"
                  ? "Serper"
                  : "Gemini Grounding"}{" "}
            • {result.queriesExecuted} query
            {result.earlyExited ? " (Early-Exit)" : ""}
          </span>
          <span className="hidden sm:inline">•</span>
          <span className="hidden sm:inline">{checkedDate}</span>
          <a
            href={`https://www.tiktok.com/search?q=${encodeURIComponent(result.keywords.layer1[0] || youtube.title)}`}
            target="_blank"
            rel="noopener noreferrer"
            title="Mở tìm kiếm trực tiếp trên TikTok để quét cả chữ in trên video (OCR) và clip mới chưa lên Google"
            className="ml-1 inline-flex items-center gap-1 rounded-lg border border-pink-500/40 bg-pink-500/15 px-2.5 py-1 text-xs font-semibold text-pink-200 transition hover:bg-pink-500/25"
          >
            Check nóng TikTok
            <ExternalLink className="h-3 w-3" />
          </a>
          <button
            type="button"
            disabled={isRunning}
            onClick={() => onRecheck(result.url)}
            title="Quét lại mới từ đầu (bỏ qua cache)"
            className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-xs font-medium text-zinc-200 transition hover:border-emerald-500 hover:text-emerald-300 disabled:opacity-40"
          >
            <RefreshCw className="h-3 w-3" />
            Quét lại
          </button>
        </div>
      </div>

      {/* Main Content Body */}
      <div className="space-y-5 p-4 sm:p-5">
        {/* Video Metadata Card */}
        <div className="flex flex-col gap-4 md:flex-row">
          {/* Thumbnail */}
          <a
            href={youtube.url}
            target="_blank"
            rel="noopener noreferrer"
            className="group relative block aspect-video w-full shrink-0 overflow-hidden rounded-xl border border-zinc-800 bg-zinc-950 md:w-72"
          >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={youtube.thumbnail}
              alt={youtube.title}
              className="h-full w-full object-cover transition duration-300 group-hover:scale-105"
            />
            {durationText && (
              <span className="absolute right-2 bottom-2 rounded bg-black/80 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-zinc-100">
                {durationText}
              </span>
            )}
          </a>

          {/* Info */}
          <div className="min-w-0 flex-1 space-y-2.5">
            <a
              href={youtube.url}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-start gap-1.5 text-base font-bold leading-snug text-zinc-100 hover:text-emerald-300"
            >
              <span>{youtube.title}</span>
              <ExternalLink className="mt-1 h-4 w-4 shrink-0 text-zinc-500" />
            </a>

            {/* Meta chips */}
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-zinc-400">
              <span className="inline-flex items-center gap-1 text-zinc-200">
                <User className="h-3.5 w-3.5 text-zinc-400" />
                {youtube.channel}
              </span>
              <span className="inline-flex items-center gap-1">
                <Calendar className="h-3.5 w-3.5 text-zinc-500" />
                {youtube.uploadDate ?? "Không rõ ngày"}
                {youtube.isNewerThan48h && (
                  <span className="ml-1 rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-amber-300">
                    MỚI &lt;48H
                  </span>
                )}
              </span>
              <span className="inline-flex items-center gap-1">
                <Eye className="h-3.5 w-3.5 text-zinc-500" />
                {formatViews(youtube.viewCount)} views
              </span>
              {youtube.officialTikTokUrl && (
                <a
                  href={youtube.officialTikTokUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 rounded-full border border-violet-500/40 bg-violet-500/15 px-2.5 py-0.5 font-medium text-violet-300 hover:bg-violet-500/25"
                >
                  <BadgeCheck className="h-3.5 w-3.5" />
                  TikTok chính chủ: {youtube.officialTikTokHandle ?? "Mở link"}
                  <ExternalLink className="h-3 w-3" />
                </a>
              )}
            </div>

            {/* Summary & Status Reason */}
            <div className="rounded-xl border border-zinc-800/90 bg-zinc-950/60 p-3 text-xs leading-relaxed text-zinc-300">
              <p>
                <strong className="text-zinc-100">Tóm tắt AI:</strong> {result.summaryVi}
              </p>
              <p className="mt-1.5 text-zinc-400">
                <strong className="text-zinc-200">Kết luận quét:</strong> {result.statusReason}
              </p>
            </div>

            {/* Traffic light reasons */}
            <div className="flex flex-wrap items-center gap-1.5">
              {trafficLight.reasons.map((reason, i) => (
                <span
                  key={i}
                  className={`rounded-md border px-2 py-0.5 text-[11px] ${
                    trafficLight.level === "RED"
                      ? "border-rose-500/30 bg-rose-500/10 text-rose-200"
                      : trafficLight.level === "YELLOW"
                        ? "border-amber-500/30 bg-amber-500/10 text-amber-200"
                        : "border-emerald-500/25 bg-emerald-500/10 text-emerald-200"
                  }`}
                >
                  • {reason}
                </span>
              ))}
            </div>
          </div>
        </div>

        {/* Tải trực tiếp video YouTube vừa quét về máy */}
        <VideoDownloadBar
          url={youtube.url}
          variant="card"
          label="Tải video YouTube này về máy"
        />

        {/* Xuất Top 150–200 Comments nhiều like nhất (ưu tiên mốc MM:SS, bỏ replies) */}
        <TopCommentsPanel url={youtube.url} title={youtube.title} />

        {/* Red / Yellow Warning Banner */}
        {trafficLight.warningNote && (
          <div
            className={`flex items-start gap-2.5 rounded-xl border p-3 text-xs font-medium ${
              trafficLight.level === "RED"
                ? "border-rose-500/50 bg-rose-500/15 text-rose-200"
                : "border-amber-500/40 bg-amber-500/10 text-amber-200"
            }`}
          >
            {trafficLight.level === "RED" ? (
              <AlertOctagon className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
            ) : (
              <Clock className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
            )}
            <span>{trafficLight.warningNote}</span>
          </div>
        )}

        {/* Expandable Transcript / Hook preview */}
        <div className="rounded-xl border border-zinc-800/80 bg-zinc-950/50">
          <button
            type="button"
            onClick={() => setShowTranscript((prev) => !prev)}
            className="flex w-full items-center justify-between px-3.5 py-2 text-xs font-medium text-zinc-400 hover:text-zinc-200"
          >
            <span>
              Xem Hook 15s & Transcript đầu video{" "}
              {youtube.hasTranscript
                ? `(${youtube.transcriptLanguage ?? "auto"} • ${youtube.transcriptSource})`
                : "(Video không có phụ đề — đã phân tích theo tiêu đề & mô tả)"}
            </span>
            {showTranscript ? (
              <ChevronUp className="h-4 w-4" />
            ) : (
              <ChevronDown className="h-4 w-4" />
            )}
          </button>

          {showTranscript && (
            <div className="space-y-2 border-t border-zinc-800/80 px-3.5 py-3 text-xs text-zinc-300">
              {youtube.hook15s ? (
                <div>
                  <span className="font-semibold text-emerald-400">Hook 15s đầu: </span>
                  <span className="italic">&ldquo;{youtube.hook15s}&rdquo;</span>
                </div>
              ) : null}
              {youtube.intro60s ? (
                <div>
                  <span className="font-semibold text-zinc-200">Transcript 60s đầu: </span>
                  <p className="mt-1 leading-relaxed text-zinc-400">{youtube.intro60s}</p>
                </div>
              ) : (
                <p className="text-zinc-500">Không trích xuất được transcript cho video này.</p>
              )}
            </div>
          )}
        </div>

        {/* TikTok Matches */}
        <TikTokMatchesList
          matches={result.matches}
          rawCandidateCount={result.rawCandidateCount}
        />

        {/* 4-Layer Keywords + Hot Check on TikTok */}
        <KeywordLayersPanel keywords={result.keywords} />
      </div>
    </article>
  );
}
