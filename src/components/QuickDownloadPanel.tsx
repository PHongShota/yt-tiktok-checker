"use client";

import { useRef, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  Download,
  Film,
  Link2,
  Loader2,
  Music,
  RefreshCw,
  Server,
  X,
  Zap,
} from "lucide-react";
import type { DownloadQuality, PublicDownloadFormat, ResolvedVideoInfo } from "@/lib/types";
import { TopCommentsPanel } from "./TopCommentsPanel";
import {
  formatDurationShort,
  formatFileSize,
  QUALITY_OPTIONS,
  requestVideoDownload,
  requestVideoInfo,
  triggerBrowserDownload,
} from "./VideoDownloadBar";

interface ReadyFile {
  downloadUrl: string;
  fileName: string;
  fileSize: number;
  title: string;
  resolution: string;
}

export function QuickDownloadPanel() {
  const [urlInput, setUrlInput] = useState("");
  const [fallbackQuality, setFallbackQuality] = useState<DownloadQuality>("best");

  // Trạng thái phân tích link nhanh kiểu ytsave.to
  const [resolving, setResolving] = useState(false);
  const [resolvedInfo, setResolvedInfo] = useState<ResolvedVideoInfo | null>(null);
  const [triggeredFormatId, setTriggeredFormatId] = useState<string | null>(null);

  // Trạng thái dự phòng tải qua máy chủ (yt-dlp đa luồng)
  const [fallbackStatus, setFallbackStatus] = useState<"idle" | "downloading" | "ready">("idle");
  const [percent, setPercent] = useState(0);
  const [statusText, setStatusText] = useState("");
  const [readyFile, setReadyFile] = useState<ReadyFile | null>(null);

  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  async function handleResolve(e?: React.FormEvent, forceRefresh = false) {
    e?.preventDefault();
    const cleaned = urlInput.trim();
    if (!cleaned) return;

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setResolving(true);
    setErrorMsg(null);
    setTriggeredFormatId(null);
    setFallbackStatus("idle");
    setReadyFile(null);

    try {
      const info = await requestVideoInfo(cleaned, forceRefresh, controller.signal);
      setResolvedInfo(info);
    } catch (err) {
      if (controller.signal.aborted) return;
      setResolvedInfo(null);
      setErrorMsg(err instanceof Error ? err.message : "Không thể phân tích đường link.");
    } finally {
      if (!controller.signal.aborted) {
        setResolving(false);
      }
    }
  }

  function handleStreamClick(fmt: PublicDownloadFormat) {
    setTriggeredFormatId(fmt.id);
    triggerBrowserDownload(fmt.streamUrl, fmt.fileName);
  }

  async function handleFallbackDownload(qualityOverride?: DownloadQuality) {
    const cleaned = (resolvedInfo?.url || urlInput).trim();
    if (!cleaned) return;

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setFallbackStatus("downloading");
    setPercent(0);
    setStatusText("Đang khởi chạy chế độ tải đa luồng dự phòng...");
    setErrorMsg(null);
    setReadyFile(null);

    let gotTerminal = false;

    try {
      await requestVideoDownload(
        cleaned,
        qualityOverride ?? fallbackQuality,
        (ev) => {
          if (ev.type === "status") {
            setStatusText(ev.message);
            if (ev.stage === "merging") setPercent(99);
          } else if (ev.type === "progress") {
            setPercent(ev.percent);
            setStatusText(ev.message);
          } else if (ev.type === "ready") {
            gotTerminal = true;
            setPercent(100);
            setFallbackStatus("ready");
            setStatusText("Tải hoàn tất!");
            setReadyFile({
              downloadUrl: ev.downloadUrl,
              fileName: ev.fileName,
              fileSize: ev.fileSize,
              title: ev.title,
              resolution: ev.resolution,
            });
            triggerBrowserDownload(ev.downloadUrl, ev.fileName);
          } else if (ev.type === "error") {
            gotTerminal = true;
            setFallbackStatus("idle");
            setErrorMsg(ev.error);
          }
        },
        controller.signal
      );

      if (!gotTerminal && !controller.signal.aborted) {
        setFallbackStatus("idle");
        setErrorMsg("Kết nối tải video kết thúc bất ngờ. Vui lòng thử lại.");
      }
    } catch (err) {
      if (controller.signal.aborted) {
        setFallbackStatus("idle");
        setStatusText("");
        return;
      }
      setFallbackStatus("idle");
      setErrorMsg(err instanceof Error ? err.message : "Đã xảy ra lỗi khi tải video.");
    }
  }

  function handleCancel() {
    abortRef.current?.abort();
    abortRef.current = null;
    setResolving(false);
    setFallbackStatus("idle");
    setPercent(0);
    setStatusText("");
  }

  const isBusy = resolving || fallbackStatus === "downloading";

  return (
    <section className="rounded-2xl border border-zinc-800 bg-zinc-900/70 p-4">
      <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-cyan-500/15 text-cyan-400">
            <Zap className="h-4 w-4" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-bold text-zinc-100">
                Tải video siêu tốc bằng link
              </h2>
              <span className="rounded-full border border-emerald-500/35 bg-emerald-500/15 px-2 py-0.5 text-[10px] font-semibold text-emerald-300">
                Stream trực tiếp • Không chờ
              </span>
            </div>
            <p className="text-[11px] text-zinc-400">
              Dán link YouTube, TikTok, Shorts, Facebook, Instagram... để lấy danh sách chất lượng và stream thẳng về máy
            </p>
          </div>
        </div>
      </div>

      <form onSubmit={(e) => void handleResolve(e)} className="flex flex-col gap-2 sm:flex-row">
        <div className="relative flex-1">
          <Link2 className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-zinc-500" />
          <input
            type="text"
            value={urlInput}
            disabled={isBusy}
            onChange={(e) => setUrlInput(e.target.value)}
            placeholder="https://www.youtube.com/watch?v=... hoặc https://www.tiktok.com/@.../video/..."
            className="w-full rounded-xl border border-zinc-800 bg-zinc-950 py-2.5 pr-9 pl-9 text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-cyan-500 focus:outline-none disabled:opacity-60"
          />
          {urlInput && !isBusy && (
            <button
              type="button"
              onClick={() => {
                setUrlInput("");
                setResolvedInfo(null);
                setErrorMsg(null);
                setReadyFile(null);
              }}
              title="Xóa link"
              className="absolute top-1/2 right-2.5 -translate-y-1/2 rounded p-0.5 text-zinc-500 hover:text-zinc-200"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>

        {isBusy ? (
          <button
            type="button"
            onClick={handleCancel}
            className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-xl border border-rose-500/50 bg-rose-500/15 px-4 py-2.5 text-xs font-semibold text-rose-200 transition hover:bg-rose-500/25"
          >
            <Loader2 className="h-4 w-4 animate-spin" />
            Hủy
          </button>
        ) : (
          <button
            type="submit"
            disabled={!urlInput.trim()}
            className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-xl bg-gradient-to-r from-cyan-500 to-emerald-500 px-4 py-2.5 text-xs font-bold text-zinc-950 shadow-md shadow-cyan-500/15 transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Zap className="h-4 w-4" />
            Lấy link tải ngay
          </button>
        )}
      </form>

      {/* Nút Xuất Top Comments ngay khi dán link YouTube */}
      {/(?:youtube\.com|youtu\.be)/i.test(resolvedInfo?.url || urlInput) && (
        <div className="mt-3">
          <TopCommentsPanel
            url={resolvedInfo?.url || urlInput}
            title={resolvedInfo?.title}
            compact
          />
        </div>
      )}

      {/* Trạng thái đang phân tích (1-2s) */}
      {resolving && (
        <div className="mt-3 flex items-center gap-2 rounded-xl border border-cyan-500/25 bg-cyan-500/5 px-3 py-2.5 text-xs text-cyan-200">
          <Loader2 className="h-4 w-4 shrink-0 animate-spin text-cyan-400" />
          <span>Đang lấy danh sách chất lượng và luồng tải trực tiếp (chỉ mất ~1–2 giây)...</span>
        </div>
      )}

      {/* Bảng chọn chất lượng kiểu ytsave.to */}
      {resolvedInfo && !resolving && (
        <div className="mt-3 overflow-hidden rounded-xl border border-zinc-800 bg-zinc-950/80">
          {/* Header Preview */}
          <div className="flex flex-col gap-3 border-b border-zinc-800/90 p-3 sm:flex-row sm:items-center">
            {resolvedInfo.thumbnail && (
              <div className="relative aspect-video w-full shrink-0 overflow-hidden rounded-lg border border-zinc-800 bg-zinc-900 sm:w-36">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={resolvedInfo.thumbnail}
                  alt={resolvedInfo.title}
                  className="h-full w-full object-cover"
                />
                {resolvedInfo.duration > 0 && (
                  <span className="absolute right-1.5 bottom-1.5 rounded bg-black/80 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-zinc-100">
                    {formatDurationShort(resolvedInfo.duration)}
                  </span>
                )}
              </div>
            )}

            <div className="min-w-0 flex-1 space-y-1">
              <h3 className="line-clamp-2 text-xs font-bold leading-snug text-zinc-100">
                {resolvedInfo.title}
              </h3>
              <div className="flex flex-wrap items-center gap-2 text-[11px] text-zinc-400">
                <span className="rounded bg-zinc-800 px-1.5 py-0.5 font-medium uppercase text-zinc-300">
                  {resolvedInfo.platform}
                </span>
                {resolvedInfo.uploader && (
                  <span className="truncate">{resolvedInfo.uploader}</span>
                )}
                {resolvedInfo.duration > 0 && (
                  <span className="inline-flex items-center gap-1">
                    <Clock className="h-3 w-3 text-zinc-500" />
                    {formatDurationShort(resolvedInfo.duration)}
                  </span>
                )}
                <span className="inline-flex items-center gap-1 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-300">
                  <Zap className="h-2.5 w-2.5" />
                  {resolvedInfo.cached
                    ? "Từ Cache (0ms)"
                    : `Phân tích ${(resolvedInfo.resolveMs / 1000).toFixed(1)}s`}
                </span>
              </div>
            </div>

            <button
              type="button"
              onClick={() => void handleResolve(undefined, true)}
              title="Làm mới danh sách link tải"
              className="inline-flex shrink-0 items-center gap-1 self-start rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-[11px] font-medium text-zinc-300 transition hover:border-cyan-500/50 hover:text-cyan-200 sm:self-center"
            >
              <RefreshCw className="h-3 w-3" />
              Làm mới
            </button>
          </div>

          {/* Danh sách nút tải 1-click cho từng độ phân giải */}
          <div className="divide-y divide-zinc-800/70">
            {resolvedInfo.formats.map((fmt) => {
              const isAudio = fmt.quality === "audio";
              const isTriggered = triggeredFormatId === fmt.id;
              return (
                <div
                  key={fmt.id}
                  className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 transition hover:bg-zinc-900/60"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <div
                      className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg ${
                        isAudio
                          ? "bg-violet-500/15 text-violet-300"
                          : fmt.resolution === "1080p" || fmt.resolution === "HD"
                            ? "bg-emerald-500/15 text-emerald-300"
                            : "bg-cyan-500/15 text-cyan-300"
                      }`}
                    >
                      {isAudio ? <Music className="h-3.5 w-3.5" /> : <Film className="h-3.5 w-3.5" />}
                    </div>

                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-xs font-semibold text-zinc-100">
                          {fmt.label}
                        </span>
                        {fmt.fps && fmt.fps >= 50 && (
                          <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-bold text-amber-300">
                            {fmt.fps}fps
                          </span>
                        )}
                        <span
                          className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                            fmt.mode === "direct_proxy"
                              ? "bg-emerald-500/15 text-emerald-300"
                              : "bg-cyan-500/15 text-cyan-300"
                          }`}
                        >
                          {fmt.mode === "direct_proxy" ? "⚡ Stream thẳng" : "⚡ Ghép trực tiếp"}
                        </span>
                      </div>
                      <div className="text-[11px] text-zinc-400">
                        {fmt.fileSize > 0 ? `~${formatFileSize(fmt.fileSize)}` : fmt.ext.toUpperCase()}
                        {fmt.mode === "ffmpeg_pipe"
                          ? " • Tải song song 6 luồng + ghép on-the-fly"
                          : " • Trình duyệt tải ngay lập tức (hỗ trợ IDM)"}
                      </div>
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() => handleStreamClick(fmt)}
                    className={`inline-flex shrink-0 items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-bold transition ${
                      isTriggered
                        ? "border border-emerald-500/50 bg-emerald-500/20 text-emerald-200 hover:bg-emerald-500/30"
                        : "bg-gradient-to-r from-cyan-500 to-emerald-500 text-zinc-950 shadow-sm hover:brightness-110"
                    }`}
                  >
                    {isTriggered ? (
                      <>
                        <CheckCircle2 className="h-3.5 w-3.5" />
                        Đang tải (Bấm tải lại)
                      </>
                    ) : (
                      <>
                        <Download className="h-3.5 w-3.5" />
                        Tải ngay
                      </>
                    )}
                  </button>
                </div>
              );
            })}
          </div>

          {/* Thanh dự phòng (khi muốn ghép file MP4 tiêu chuẩn hoặc gặp lỗi stream) */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-zinc-800/90 bg-zinc-900/50 px-3 py-2 text-[11px] text-zinc-400">
            <span className="flex items-center gap-1.5">
              <Server className="h-3.5 w-3.5 text-zinc-500" />
              Cần file MP4 đóng gói chuẩn cho phần mềm dựng phim cũ hoặc lỗi stream?
            </span>
            <div className="flex items-center gap-1.5">
              <select
                value={fallbackQuality}
                disabled={isBusy}
                onChange={(e) => setFallbackQuality(e.target.value as DownloadQuality)}
                className="rounded-md border border-zinc-700 bg-zinc-950 px-2 py-1 text-[11px] text-zinc-300"
              >
                {QUALITY_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={isBusy}
                onClick={() => void handleFallbackDownload()}
                className="rounded-md border border-zinc-700 bg-zinc-800 px-2.5 py-1 font-medium text-zinc-200 transition hover:border-cyan-500/50 hover:text-cyan-200 disabled:opacity-40"
              >
                Tải dự phòng (yt-dlp)
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Tiến trình chế độ dự phòng */}
      {fallbackStatus === "downloading" && (
        <div className="mt-3 space-y-1.5">
          <div className="flex items-center justify-between text-xs text-cyan-200">
            <span className="flex items-center gap-1.5">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-cyan-400" />
              {statusText || "Đang xử lý video..."}
            </span>
            {percent > 0 && <span className="font-mono font-semibold">{Math.round(percent)}%</span>}
          </div>
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-zinc-800">
            <div
              className="h-full rounded-full bg-gradient-to-r from-cyan-400 to-emerald-400 transition-all duration-300"
              style={{ width: `${Math.max(4, Math.min(100, percent))}%` }}
            />
          </div>
        </div>
      )}

      {fallbackStatus === "ready" && readyFile && (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-500/35 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-200">
          <div className="flex min-w-0 items-center gap-2">
            <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
            <span className="truncate font-medium" title={readyFile.fileName}>
              Đã tải xong: {readyFile.title}
            </span>
            <span className="shrink-0 rounded bg-emerald-500/20 px-1.5 py-0.5 text-[11px] font-semibold">
              {readyFile.resolution} • {formatFileSize(readyFile.fileSize)}
            </span>
          </div>
          <a
            href={readyFile.downloadUrl}
            download={readyFile.fileName}
            className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-emerald-400/50 bg-emerald-500/20 px-2.5 py-1 font-semibold text-emerald-100 hover:bg-emerald-500/30"
          >
            <Download className="h-3 w-3" />
            Lưu lại file
          </a>
        </div>
      )}

      {errorMsg && (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
          <div className="flex items-center gap-2">
            <AlertCircle className="h-4 w-4 shrink-0 text-rose-400" />
            <span>{errorMsg}</span>
          </div>
          <div className="flex items-center gap-2">
            {urlInput.trim() && !isBusy && (
              <>
                <a
                  href="https://app.ytsave.to/en4/"
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={() => {
                    try { void navigator.clipboard?.writeText(urlInput.trim()); } catch { /* ignore */ }
                  }}
                  title="Tự copy link video và mở ytsave.to tải trực tiếp khi IP Render bị YouTube chặn"
                  className="rounded-md border border-cyan-400/40 bg-cyan-500/15 px-2 py-1 text-[11px] font-semibold text-cyan-200 hover:bg-cyan-500/25"
                >
                  Copy &amp; Mở ytsave.to
                </a>
                <button
                  type="button"
                  onClick={() => void handleFallbackDownload("best")}
                  className="rounded-md border border-rose-400/40 bg-rose-500/20 px-2 py-1 text-[11px] font-semibold text-rose-100 hover:bg-rose-500/30"
                >
                  Thử tải dự phòng
                </button>
              </>
            )}
            <button
              type="button"
              onClick={() => setErrorMsg(null)}
              className="text-rose-300 hover:text-rose-100"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
