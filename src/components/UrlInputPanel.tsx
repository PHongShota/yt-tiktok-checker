"use client";

import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, Loader2, Play, RefreshCw, Sparkles, Trash2 } from "lucide-react";
import type { HistorySummaryItem } from "@/lib/types";

interface UrlInputPanelProps {
  isRunning: boolean;
  onStartCheck: (rawInput: string, forceRecheck: boolean) => void;
  onLoadCachedResult: (videoId: string) => void;
}

function extractVideoIdClient(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  if (/^[A-Za-z0-9_-]{11}$/.test(trimmed)) return trimmed;
  const m = trimmed.match(/(?:v=|\/v\/|\/embed\/|\/shorts\/|\/live\/|youtu\.be\/)([A-Za-z0-9_-]{11})/);
  return m?.[1] ?? null;
}

export function UrlInputPanel({
  isRunning,
  onStartCheck,
  onLoadCachedResult,
}: UrlInputPanelProps) {
  const [rawInput, setRawInput] = useState("");
  const [forceRecheck, setForceRecheck] = useState(false);
  const [existingMap, setExistingMap] = useState<Record<string, HistorySummaryItem>>({});

  const parsedStats = useMemo(() => {
    const lines = rawInput
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const validIds: string[] = [];
    const seen = new Set<string>();
    let invalidCount = 0;

    for (const line of lines) {
      const id = extractVideoIdClient(line);
      if (id) {
        if (!seen.has(id)) {
          seen.add(id);
          validIds.push(id);
        }
      } else {
        invalidCount++;
      }
    }
    return { validIds, invalidCount, totalLines: lines.length };
  }, [rawInput]);

  // Kiểm tra tức thì xem có link nào đã từng quét trong SQLite hay chưa
  useEffect(() => {
    if (parsedStats.validIds.length === 0) {
      setExistingMap({});
      return;
    }

    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const res = await fetch(
          `/api/history?checkIds=${encodeURIComponent(parsedStats.validIds.join(","))}`,
          { signal: controller.signal }
        );
        if (!res.ok) return;
        const data = (await res.json()) as { existing?: Record<string, HistorySummaryItem> };
        setExistingMap(data.existing ?? {});
      } catch {
        // ignore abort/network
      }
    }, 250);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [parsedStats.validIds]);

  const duplicateList = useMemo(
    () =>
      parsedStats.validIds
        .filter((id) => Boolean(existingMap[id]))
        .map((id) => existingMap[id]),
    [parsedStats.validIds, existingMap]
  );

  function handleSubmit() {
    if (isRunning || parsedStats.validIds.length === 0) return;
    onStartCheck(rawInput, forceRecheck);
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      handleSubmit();
    }
  }

  return (
    <section className="rounded-2xl border border-zinc-800 bg-zinc-900/70 p-4 shadow-lg">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold text-zinc-100">
            Dán link YouTube cần kiểm tra
          </h2>
          <p className="text-xs text-zinc-400">
            Hỗ trợ check đơn lẻ hoặc hàng loạt (mỗi dòng 1 link: watch, shorts, youtu.be). Nhấn{" "}
            <kbd className="rounded border border-zinc-700 bg-zinc-800 px-1 py-0.5 text-[10px] text-zinc-300">
              Ctrl + Enter
            </kbd>{" "}
            để chạy nhanh.
          </p>
        </div>

        <div className="flex items-center gap-2 text-xs">
          {parsedStats.validIds.length > 0 && (
            <span className="rounded-full bg-emerald-500/15 px-2.5 py-0.5 font-medium text-emerald-300">
              {parsedStats.validIds.length} link hợp lệ
            </span>
          )}
          {parsedStats.invalidCount > 0 && (
            <span className="rounded-full bg-rose-500/15 px-2.5 py-0.5 font-medium text-rose-300">
              {parsedStats.invalidCount} dòng không hợp lệ
            </span>
          )}
          {rawInput.trim() && (
            <button
              type="button"
              disabled={isRunning}
              onClick={() => setRawInput("")}
              className="flex items-center gap-1 rounded-md px-2 py-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200 disabled:opacity-40"
            >
              <Trash2 className="h-3.5 w-3.5" />
              Xóa ô nhập
            </button>
          )}
        </div>
      </div>

      <textarea
        rows={4}
        value={rawInput}
        onChange={(e) => setRawInput(e.target.value)}
        onKeyDown={handleKeyDown}
        disabled={isRunning}
        placeholder={"https://www.youtube.com/watch?v=...\nhttps://youtu.be/...\nhttps://www.youtube.com/shorts/..."}
        className="w-full resize-y rounded-xl border border-zinc-800 bg-zinc-950 p-3 font-mono text-xs leading-relaxed text-zinc-100 placeholder:text-zinc-600 focus:border-emerald-500/70 focus:outline-none disabled:opacity-60"
      />

      {/* Cảnh báo ngay khi dán trùng link đã quét trong lịch sử */}
      {duplicateList.length > 0 && (
        <div className="mt-3 rounded-xl border border-amber-500/35 bg-amber-500/10 p-3">
          <div className="flex items-center gap-2 text-xs font-semibold text-amber-300">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <span>
              Phát hiện {duplicateList.length} link đã từng kiểm tra trong lịch sử! (Mặc định dùng lại cache — 0 API call)
            </span>
          </div>
          <div className="mt-2 flex flex-wrap gap-2">
            {duplicateList.map((item) => (
              <button
                key={item.videoId}
                type="button"
                onClick={() => onLoadCachedResult(item.videoId)}
                className="flex items-center gap-1.5 rounded-lg border border-amber-500/30 bg-zinc-950/80 px-2.5 py-1 text-left text-xs text-zinc-200 transition hover:border-amber-400 hover:bg-zinc-900"
              >
                <span className="max-w-[220px] truncate font-medium">{item.title}</span>
                <span className="text-[10px] text-amber-300">• Xem lại</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Action bar */}
      <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
        <label className="flex cursor-pointer items-center gap-2 text-xs text-zinc-300">
          <input
            type="checkbox"
            checked={forceRecheck}
            onChange={(e) => setForceRecheck(e.target.checked)}
            disabled={isRunning}
            className="h-3.5 w-3.5 rounded border-zinc-600 bg-zinc-900 accent-emerald-500"
          />
          <RefreshCw className="h-3.5 w-3.5 text-zinc-400" />
          <span>Quét lại mới (bỏ qua cache lịch sử nếu có link cũ)</span>
        </label>

        <button
          type="button"
          onClick={handleSubmit}
          disabled={isRunning || parsedStats.validIds.length === 0}
          className="flex items-center gap-2 rounded-xl bg-emerald-500 px-5 py-2.5 text-sm font-semibold text-zinc-950 shadow-lg shadow-emerald-500/20 transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-40"
        >
          {isRunning ? (
            <>
              <Loader2 className="h-4 w-4 animate-spin" />
              Đang quét...
            </>
          ) : (
            <>
              <Play className="h-4 w-4 fill-current" />
              Kiểm tra ngay
              {parsedStats.validIds.length > 1 && ` (${parsedStats.validIds.length} video)`}
              <Sparkles className="h-3.5 w-3.5" />
            </>
          )}
        </button>
      </div>
    </section>
  );
}
