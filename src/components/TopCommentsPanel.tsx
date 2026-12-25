"use client";

import { useEffect, useState } from "react";
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  Copy,
  Download,
  Loader2,
  MessageSquareText,
} from "lucide-react";

interface FormattedTopComment {
  likeCount: number;
  likeLabel: string;
  text: string;
  hasTimestamp: boolean;
  firstTimestamp: string | null;
  line: string;
}

interface TopCommentsApiResponse {
  ok: boolean;
  error?: string;
  videoId?: string;
  title?: string;
  source?: "youtube-api" | "yt-dlp";
  totalCount?: number;
  timestampedCount?: number;
  comments?: FormattedTopComment[];
  plainText?: string;
  fileName?: string;
}

interface TopCommentsPanelProps {
  url: string;
  title?: string;
  compact?: boolean;
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fallback below
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function downloadTxtBlob(content: string, fileName: string): void {
  const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
  const blobUrl = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = blobUrl;
  a.download = fileName || "top_comments.txt";
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(blobUrl), 2000);
}

export function TopCommentsPanel({ url, title, compact = false }: TopCommentsPanelProps) {
  const [limit, setLimit] = useState<number>(200);
  const [loading, setLoading] = useState(false);
  const [data, setData] = useState<TopCommentsApiResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [showPreview, setShowPreview] = useState(true);

  useEffect(() => {
    setData(null);
    setError(null);
    setCopied(false);
  }, [url]);

  async function handleExport(mode: "copy" | "txt") {
    const cleaned = url.trim();
    if (!cleaned) return;

    // Nếu đã tải sẵn đủ dữ liệu cho đúng url & limit -> dùng ngay không cần gọi lại API
    if (data?.ok && data.plainText && data.videoId && !loading) {
      if (mode === "copy") {
        const ok = await copyTextToClipboard(data.plainText);
        if (ok) {
          setCopied(true);
          setTimeout(() => setCopied(false), 2400);
        }
      } else {
        downloadTxtBlob(data.plainText, data.fileName || "top_comments.txt");
      }
      return;
    }

    setLoading(true);
    setError(null);
    setCopied(false);

    try {
      const res = await fetch("/api/comments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: cleaned, limit, title }),
      });
      const json = (await res.json().catch(() => ({}))) as TopCommentsApiResponse;
      if (!res.ok || !json.ok || !json.plainText) {
        throw new Error(json.error || `Không lấy được Top Comments (HTTP ${res.status})`);
      }

      setData(json);
      setShowPreview(true);

      if (mode === "txt") {
        downloadTxtBlob(json.plainText, json.fileName || "top_comments.txt");
      } else {
        const ok = await copyTextToClipboard(json.plainText);
        if (ok) {
          setCopied(true);
          setTimeout(() => setCopied(false), 2600);
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Đã xảy ra lỗi khi lấy Top Comments.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div
      className={`rounded-xl border border-amber-500/25 bg-zinc-950/70 ${
        compact ? "p-2.5" : "p-3"
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-amber-500/15 text-amber-300">
            <MessageSquareText className="h-4 w-4" />
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs font-bold text-zinc-100">
                Xuất Top Comments YouTube
              </span>
              <span className="rounded-full border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-[10px] font-medium text-amber-200">
                Ưu tiên mốc MM:SS • Bỏ replies
              </span>
            </div>
            {data?.ok ? (
              <p className="text-[11px] text-emerald-300">
                ✓ Đã lấy {data.totalCount} bình luận ({data.timestampedCount} có mốc thời gian) •{" "}
                {data.source === "youtube-api" ? "YouTube API" : "yt-dlp"}
              </p>
            ) : (
              <p className="text-[11px] text-zinc-400">
                Lọc top bình luận nhiều like nhất, gọn nhẹ dạng <code className="text-zinc-300">[4.2K likes] 08:32 ...</code> để dán hoặc tải .txt
              </p>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <select
            value={limit}
            disabled={loading}
            onChange={(e) => {
              setLimit(Number(e.target.value) || 200);
              setData(null);
            }}
            title="Số lượng Top Comments tối đa"
            className="rounded-lg border border-zinc-700 bg-zinc-900 px-2 py-1.5 text-xs text-zinc-200 focus:border-amber-400 focus:outline-none disabled:opacity-50"
          >
            <option value={150}>Top 150</option>
            <option value={200}>Top 200</option>
          </select>

          <button
            type="button"
            disabled={loading || !url.trim()}
            onClick={() => void handleExport("copy")}
            className="inline-flex items-center gap-1.5 rounded-lg bg-amber-400 px-3 py-1.5 text-xs font-bold text-zinc-950 transition hover:bg-amber-300 disabled:cursor-not-allowed disabled:opacity-45"
          >
            {loading ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : copied ? (
              <Check className="h-3.5 w-3.5" />
            ) : (
              <Copy className="h-3.5 w-3.5" />
            )}
            {loading
              ? "Đang lấy..."
              : copied
                ? "Đã copy Clipboard!"
                : data?.ok
                  ? "Copy lại"
                  : "Xuất Top Comments (Copy)"}
          </button>

          <button
            type="button"
            disabled={loading || !url.trim()}
            onClick={() => void handleExport("txt")}
            title="Tải file .txt gọn nhẹ về máy"
            className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/15 px-3 py-1.5 text-xs font-semibold text-amber-200 transition hover:bg-amber-500/25 disabled:cursor-not-allowed disabled:opacity-45"
          >
            <Download className="h-3.5 w-3.5" />
            Tải .txt
          </button>

          {data?.ok && (
            <button
              type="button"
              onClick={() => setShowPreview((p) => !p)}
              className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-900 px-2 py-1.5 text-[11px] font-medium text-zinc-300 hover:border-zinc-500"
            >
              {showPreview ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
              {showPreview ? "Ẩn" : "Xem"}
            </button>
          )}
        </div>
      </div>

      {error && (
        <div className="mt-2.5 flex items-center gap-2 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
          <AlertCircle className="h-4 w-4 shrink-0 text-rose-400" />
          <span>{error}</span>
        </div>
      )}

      {data?.ok && showPreview && data.comments && data.comments.length > 0 && (
        <div className="mt-2.5 overflow-hidden rounded-lg border border-zinc-800 bg-zinc-900/90">
          <div className="flex items-center justify-between border-b border-zinc-800 bg-zinc-950/70 px-3 py-1.5 text-[11px] text-zinc-400">
            <span className="inline-flex items-center gap-1.5">
              <Clock className="h-3 w-3 text-amber-400" />
              Đang hiện {data.comments.length} bình luận (đã đẩy {data.timestampedCount} bình luận có mốc thời gian lên đầu)
            </span>
            <span className="font-mono text-[10px] text-zinc-500">{data.fileName}</span>
          </div>
          <div className="max-h-56 overflow-y-auto p-2.5 font-mono text-[11px] leading-relaxed">
            {data.comments.map((c, idx) => (
              <div
                key={idx}
                className={`border-b border-zinc-800/50 py-1 last:border-b-0 ${
                  c.hasTimestamp ? "text-amber-100" : "text-zinc-300"
                }`}
              >
                <span
                  className={`mr-1.5 font-semibold ${
                    c.hasTimestamp ? "text-amber-400" : "text-emerald-400"
                  }`}
                >
                  [{c.likeLabel} {c.likeCount === 1 ? "like" : "likes"}]
                </span>
                <span>{c.text}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
