"use client";

import { useRef, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  Download,
  Loader2,
  X,
} from "lucide-react";
import type { DownloadQuality, DownloadStreamEvent } from "@/lib/types";

export const QUALITY_OPTIONS: { value: DownloadQuality; label: string }[] = [
  { value: "best", label: "Tốt nhất (MP4)" },
  { value: "1080p", label: "1080p MP4" },
  { value: "720p", label: "720p MP4" },
  { value: "480p", label: "480p MP4" },
  { value: "audio", label: "Chỉ âm thanh" },
];

export function formatFileSize(bytes: number): string {
  if (!bytes || bytes <= 0) return "";
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(0)} KB`;
  }
  return `${bytes} B`;
}

export function triggerBrowserDownload(downloadUrl: string, fileName: string): void {
  const a = document.createElement("a");
  a.href = downloadUrl;
  a.download = fileName;
  a.rel = "noopener noreferrer";
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
}

export async function requestVideoDownload(
  url: string,
  quality: DownloadQuality,
  onEvent: (event: DownloadStreamEvent) => void,
  signal?: AbortSignal
): Promise<void> {
  const res = await fetch("/api/download", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url, quality }),
    signal,
  });

  if (!res.ok) {
    const errData = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(errData.error || `Không thể tải video (HTTP ${res.status})`);
  }

  if (!res.body) {
    throw new Error("Trình duyệt không hỗ trợ streaming tải xuống.");
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";

  const processChunk = (chunk: string) => {
    const lines = chunk.split(/\r?\n/);
    for (const rawLine of lines) {
      if (!rawLine.startsWith("data:")) continue;
      const jsonStr = rawLine.slice(5).trim();
      if (!jsonStr) continue;
      try {
        const event = JSON.parse(jsonStr) as DownloadStreamEvent;
        onEvent(event);
      } catch {
        // ignore malformed keepalive/partial event
      }
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    const chunks = buffer.split(/\r?\n\r?\n/);
    buffer = chunks.pop() ?? "";

    for (const chunk of chunks) {
      processChunk(chunk);
    }
  }

  buffer += decoder.decode();
  if (buffer.trim()) {
    processChunk(buffer);
  }
}

interface ReadyInfo {
  downloadUrl: string;
  fileName: string;
  fileSize: number;
  resolution: string;
  hasFfmpeg: boolean;
}

interface VideoDownloadBarProps {
  url: string;
  variant?: "card" | "compact";
  defaultQuality?: DownloadQuality;
  label?: string;
}

export function VideoDownloadBar({
  url,
  variant = "card",
  defaultQuality = "best",
  label,
}: VideoDownloadBarProps) {
  const [quality, setQuality] = useState<DownloadQuality>(defaultQuality);
  const [status, setStatus] = useState<"idle" | "downloading" | "ready" | "error">("idle");
  const [percent, setPercent] = useState(0);
  const [statusText, setStatusText] = useState("");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [readyInfo, setReadyInfo] = useState<ReadyInfo | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  async function handleStartDownload() {
    if (!url.trim()) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setStatus("downloading");
    setPercent(0);
    setStatusText("Đang kết nối...");
    setErrorMsg(null);
    setReadyInfo(null);

    let gotTerminal = false;

    try {
      await requestVideoDownload(
        url,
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
            setStatusText("Đã sẵn sàng!");
            setReadyInfo({
              downloadUrl: ev.downloadUrl,
              fileName: ev.fileName,
              fileSize: ev.fileSize,
              resolution: ev.resolution,
              hasFfmpeg: ev.hasFfmpeg,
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
      setErrorMsg(err instanceof Error ? err.message : "Lỗi không xác định khi tải video.");
    }
  }

  function handleCancel() {
    abortRef.current?.abort();
    abortRef.current = null;
    setStatus("idle");
    setPercent(0);
    setStatusText("");
  }

  if (variant === "compact") {
    return (
      <div className="flex flex-col items-end gap-1">
        <div className="flex items-center gap-1">
          {status === "downloading" ? (
            <button
              type="button"
              onClick={handleCancel}
              title={statusText || "Đang tải video... Bấm để hủy"}
              className="inline-flex items-center gap-1 rounded-lg border border-cyan-500/50 bg-cyan-500/15 px-2.5 py-1.5 text-xs font-medium text-cyan-200 transition hover:border-rose-500/60 hover:bg-rose-500/15 hover:text-rose-200"
            >
              <Loader2 className="h-3 w-3 animate-spin" />
              <span>{percent > 0 ? `${Math.round(percent)}%` : "Đang tải"}</span>
              <X className="h-3 w-3 opacity-70" />
            </button>
          ) : status === "ready" && readyInfo ? (
            <a
              href={readyInfo.downloadUrl}
              download={readyInfo.fileName}
              title={`Đã tải (${readyInfo.resolution} • ${formatFileSize(readyInfo.fileSize)}) • Bấm để lưu lại`}
              className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/50 bg-emerald-500/15 px-2.5 py-1.5 text-xs font-medium text-emerald-300 transition hover:bg-emerald-500/25"
            >
              <CheckCircle2 className="h-3 w-3" />
              <span>Tải lại</span>
            </a>
          ) : (
            <button
              type="button"
              onClick={() => void handleStartDownload()}
              title="Tải trực tiếp video này về máy"
              className="inline-flex items-center gap-1 rounded-lg border border-cyan-500/40 bg-cyan-500/15 px-2.5 py-1.5 text-xs font-medium text-cyan-200 transition hover:border-cyan-400 hover:bg-cyan-500/25"
            >
              <Download className="h-3 w-3" />
              <span>{label ?? "Tải MP4"}</span>
            </button>
          )}
        </div>
        {status === "error" && errorMsg && (
          <span
            className="max-w-[220px] truncate text-[10px] text-rose-300"
            title={errorMsg}
          >
            {errorMsg}
          </span>
        )}
      </div>
    );
  }

  // variant === "card" (dùng trực tiếp trên ResultCard sau khi quét xong)
  return (
    <div className="rounded-xl border border-cyan-500/25 bg-zinc-950/75 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex items-center gap-2 text-xs">
          <Download className="h-4 w-4 shrink-0 text-cyan-400" />
          <span className="font-semibold text-zinc-200">
            {label ?? "Tải video trực tiếp về máy"}
          </span>
          {status === "ready" && readyInfo && (
            <span className="inline-flex items-center gap-1 rounded-md border border-emerald-500/40 bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-300">
              <CheckCircle2 className="h-3 w-3" />
              {readyInfo.resolution} • {formatFileSize(readyInfo.fileSize)}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select
            value={quality}
            disabled={status === "downloading"}
            onChange={(e) => setQuality(e.target.value as DownloadQuality)}
            className="rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-200 focus:border-cyan-500 focus:outline-none disabled:opacity-50"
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
              className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/50 bg-rose-500/15 px-3 py-1.5 text-xs font-semibold text-rose-200 transition hover:bg-rose-500/25"
            >
              <X className="h-3.5 w-3.5" />
              Hủy tải
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void handleStartDownload()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-gradient-to-r from-cyan-500 to-emerald-500 px-3.5 py-1.5 text-xs font-bold text-zinc-950 shadow-sm transition hover:brightness-110"
            >
              <Download className="h-3.5 w-3.5" />
              {status === "ready" ? "Tải lại chất lượng này" : "Tải video"}
            </button>
          )}

          {status === "ready" && readyInfo && (
            <a
              href={readyInfo.downloadUrl}
              download={readyInfo.fileName}
              className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/50 bg-emerald-500/15 px-2.5 py-1.5 text-xs font-semibold text-emerald-200 transition hover:bg-emerald-500/25"
            >
              Lưu file
            </a>
          )}
        </div>
      </div>

      {status === "downloading" && (
        <div className="mt-2.5 space-y-1.5">
          <div className="flex items-center justify-between text-[11px] text-cyan-200">
            <span className="flex items-center gap-1.5">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-cyan-400" />
              {statusText || "Đang chuẩn bị tải video..."}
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

      {status === "error" && errorMsg && (
        <div className="mt-2.5 flex items-center justify-between gap-2 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
          <div className="flex items-center gap-1.5">
            <AlertCircle className="h-3.5 w-3.5 shrink-0 text-rose-400" />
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
    </div>
  );
}
