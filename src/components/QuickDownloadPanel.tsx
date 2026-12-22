"use client";

import { useRef, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  Download,
  Link2,
  Loader2,
  X,
} from "lucide-react";
import type { DownloadQuality } from "@/lib/types";
import {
  formatFileSize,
  QUALITY_OPTIONS,
  requestVideoDownload,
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
  const [quality, setQuality] = useState<DownloadQuality>("best");
  const [status, setStatus] = useState<"idle" | "downloading" | "ready" | "error">("idle");
  const [percent, setPercent] = useState(0);
  const [statusText, setStatusText] = useState("");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [readyFile, setReadyFile] = useState<ReadyFile | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const cleaned = urlInput.trim();
    if (!cleaned) return;

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setStatus("downloading");
    setPercent(0);
    setStatusText("Đang kiểm tra đường link...");
    setErrorMsg(null);
    setReadyFile(null);

    let gotTerminal = false;

    try {
      await requestVideoDownload(
        cleaned,
        quality,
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
            setStatus("ready");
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
            setStatus("error");
            setErrorMsg(ev.error);
          }
        },
        controller.signal
      );

      if (!gotTerminal && !controller.signal.aborted) {
        setStatus("error");
        setErrorMsg("Kết nối tải video kết thúc bất ngờ. Vui lòng thử lại.");
      }
    } catch (err) {
      if (controller.signal.aborted) {
        setStatus("idle");
        setStatusText("");
        return;
      }
      setStatus("error");
      setErrorMsg(err instanceof Error ? err.message : "Đã xảy ra lỗi khi tải video.");
    }
  }

  function handleCancel() {
    abortRef.current?.abort();
    abortRef.current = null;
    setStatus("idle");
    setPercent(0);
    setStatusText("");
  }

  return (
    <section className="rounded-2xl border border-zinc-800 bg-zinc-900/70 p-4">
      <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-cyan-500/15 text-cyan-400">
            <Download className="h-4 w-4" />
          </div>
          <div>
            <h2 className="text-sm font-bold text-zinc-100">
              Tải video nhanh bằng link
            </h2>
            <p className="text-[11px] text-zinc-400">
              Dán link YouTube, TikTok, Shorts, Facebook, Instagram... để tải thẳng MP4/Audio trong tool
            </p>
          </div>
        </div>
      </div>

      <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-col gap-2 sm:flex-row">
        <div className="relative flex-1">
          <Link2 className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-zinc-500" />
          <input
            type="text"
            value={urlInput}
            disabled={status === "downloading"}
            onChange={(e) => setUrlInput(e.target.value)}
            placeholder="https://www.youtube.com/watch?v=... hoặc https://www.tiktok.com/@.../video/..."
            className="w-full rounded-xl border border-zinc-800 bg-zinc-950 py-2.5 pr-9 pl-9 text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-cyan-500 focus:outline-none disabled:opacity-60"
          />
          {urlInput && status !== "downloading" && (
            <button
              type="button"
              onClick={() => setUrlInput("")}
              title="Xóa link"
              className="absolute top-1/2 right-2.5 -translate-y-1/2 rounded p-0.5 text-zinc-500 hover:text-zinc-200"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>

        <select
          value={quality}
          disabled={status === "downloading"}
          onChange={(e) => setQuality(e.target.value as DownloadQuality)}
          className="rounded-xl border border-zinc-800 bg-zinc-950 px-3 py-2.5 text-xs text-zinc-200 focus:border-cyan-500 focus:outline-none disabled:opacity-60"
        >
          {QUALITY_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>

        {status === "downloading" ? (
          <button
            type="button"
            onClick={handleCancel}
            className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-xl border border-rose-500/50 bg-rose-500/15 px-4 py-2.5 text-xs font-semibold text-rose-200 transition hover:bg-rose-500/25"
          >
            <X className="h-4 w-4" />
            Hủy tải
          </button>
        ) : (
          <button
            type="submit"
            disabled={!urlInput.trim()}
            className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-xl bg-gradient-to-r from-cyan-500 to-emerald-500 px-4 py-2.5 text-xs font-bold text-zinc-950 shadow-md shadow-cyan-500/15 transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Download className="h-4 w-4" />
            Tải video
          </button>
        )}
      </form>

      {status === "downloading" && (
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

      {status === "ready" && readyFile && (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-500/35 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-200">
          <div className="flex min-w-0 items-center gap-2">
            <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
            <span className="truncate font-medium" title={readyFile.fileName}>
              Đã tải: {readyFile.title}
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

      {status === "error" && errorMsg && (
        <div className="mt-3 flex items-center justify-between gap-2 rounded-xl border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
          <div className="flex items-center gap-2">
            <AlertCircle className="h-4 w-4 shrink-0 text-rose-400" />
            <span>{errorMsg}</span>
          </div>
          <button
            type="button"
            onClick={() => {
              setStatus("idle");
              setErrorMsg(null);
            }}
            className="text-rose-300 hover:text-rose-100"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
    </section>
  );
}
