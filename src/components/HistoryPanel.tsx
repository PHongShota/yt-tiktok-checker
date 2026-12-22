"use client";

import { useCallback, useEffect, useState } from "react";
import { Eye, Loader2, Search, Trash2 } from "lucide-react";
import type { HistorySummaryItem, OverallStatus, TrafficLightLevel } from "@/lib/types";
import { VideoDownloadBar } from "./VideoDownloadBar";

interface HistoryPanelProps {
  refreshSignal: number;
  onSelectVideo: (videoId: string) => void;
  onHistoryChanged: () => void;
}

export function HistoryPanel({
  refreshSignal,
  onSelectVideo,
  onHistoryChanged,
}: HistoryPanelProps) {
  const [items, setItems] = useState<HistorySummaryItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState<OverallStatus | "ALL">("ALL");
  const [trafficLight, setTrafficLight] = useState<TrafficLightLevel | "ALL">("ALL");

  const fetchHistory = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (query.trim()) params.set("q", query.trim());
      if (status !== "ALL") params.set("status", status);
      if (trafficLight !== "ALL") params.set("trafficLight", trafficLight);

      const res = await fetch(`/api/history?${params.toString()}`);
      if (!res.ok) return;
      const data = (await res.json()) as { items?: HistorySummaryItem[] };
      setItems(data.items ?? []);
    } finally {
      setLoading(false);
    }
  }, [query, status, trafficLight]);

  useEffect(() => {
    const timer = setTimeout(() => {
      void fetchHistory();
    }, 180);
    return () => clearTimeout(timer);
  }, [fetchHistory, refreshSignal]);

  async function handleDelete(videoId: string) {
    await fetch(`/api/history?videoId=${encodeURIComponent(videoId)}`, {
      method: "DELETE",
    });
    setItems((prev) => prev.filter((item) => item.videoId !== videoId));
    onHistoryChanged();
  }

  async function handleClearAll() {
    if (!window.confirm("Xóa toàn bộ lịch sử đã quét trong SQLite?")) return;
    await fetch("/api/history?all=true", { method: "DELETE" });
    setItems([]);
    onHistoryChanged();
  }

  return (
    <section className="space-y-4">
      {/* Filter Bar */}
      <div className="flex flex-wrap items-center gap-2 rounded-2xl border border-zinc-800 bg-zinc-900/70 p-3">
        <div className="relative min-w-[220px] flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-zinc-500" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Tìm theo tiêu đề, tên kênh hoặc video ID..."
            className="w-full rounded-lg border border-zinc-800 bg-zinc-950 py-2 pr-3 pl-9 text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-emerald-500 focus:outline-none"
          />
        </div>

        <select
          value={status}
          onChange={(e) => setStatus(e.target.value as OverallStatus | "ALL")}
          className="rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-xs text-zinc-200 focus:border-emerald-500 focus:outline-none"
        >
          <option value="ALL">Tất cả trạng thái</option>
          <option value="NOT_FOUND">Chưa thấy trùng</option>
          <option value="SUSPECTED_REUP">Nghi ngờ đã có người làm</option>
          <option value="OFFICIAL_TIKTOK">Chính chủ có TikTok</option>
        </select>

        <select
          value={trafficLight}
          onChange={(e) => setTrafficLight(e.target.value as TrafficLightLevel | "ALL")}
          className="rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-xs text-zinc-200 focus:border-emerald-500 focus:outline-none"
        >
          <option value="ALL">Tất cả màu đèn</option>
          <option value="GREEN">Đèn Xanh</option>
          <option value="YELLOW">Đèn Vàng</option>
          <option value="RED">Đèn Đỏ</option>
        </select>

        {items.length > 0 && (
          <button
            type="button"
            onClick={handleClearAll}
            className="flex items-center gap-1 rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-xs text-zinc-400 hover:border-rose-500/50 hover:text-rose-400"
          >
            <Trash2 className="h-3.5 w-3.5" />
            Xóa hết
          </button>
        )}
      </div>

      {/* List */}
      {loading ? (
        <div className="flex items-center justify-center py-12 text-xs text-zinc-400">
          <Loader2 className="mr-2 h-4 w-4 animate-spin" />
          Đang tải lịch sử...
        </div>
      ) : items.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-zinc-800 bg-zinc-900/40 py-14 text-center text-sm text-zinc-500">
          Chưa có video nào khớp bộ lọc trong lịch sử.
        </div>
      ) : (
        <div className="space-y-2">
          {items.map((item) => {
            const statusStyle = {
              NOT_FOUND: {
                text: "CHƯA THẤY TRÙNG",
                cls: "bg-emerald-500/15 text-emerald-300 border-emerald-500/30",
              },
              SUSPECTED_REUP: {
                text: `NGHI TRÙNG (${item.matchCount})`,
                cls: "bg-rose-500/15 text-rose-300 border-rose-500/30",
              },
              OFFICIAL_TIKTOK: {
                text: "CHÍNH CHỦ CÓ TIKTOK",
                cls: "bg-violet-500/15 text-violet-300 border-violet-500/30",
              },
            }[item.overallStatus];

            const dotCls = {
              RED: "bg-rose-500",
              YELLOW: "bg-amber-400",
              GREEN: "bg-emerald-400",
            }[item.trafficLight];

            return (
              <div
                key={item.videoId}
                className="flex flex-wrap items-center gap-3 rounded-xl border border-zinc-800 bg-zinc-900/70 p-3 transition hover:border-zinc-700"
              >
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={item.thumbnail}
                  alt={item.title}
                  className="h-14 w-24 shrink-0 rounded-lg border border-zinc-800 object-cover"
                />

                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-semibold text-zinc-100">
                    {item.title}
                  </div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-zinc-400">
                    <span>{item.channel}</span>
                    <span>•</span>
                    <span>{new Date(item.checkedAt).toLocaleString("vi-VN")}</span>
                  </div>
                </div>

                <div className="flex items-center gap-2">
                  <span
                    title={`Đèn ${item.trafficLight}`}
                    className={`h-2.5 w-2.5 rounded-full ${dotCls}`}
                  />
                  <span
                    className={`rounded-md border px-2 py-0.5 text-[11px] font-semibold ${statusStyle.cls}`}
                  >
                    {statusStyle.text}
                  </span>

                  <VideoDownloadBar
                    url={item.url}
                    variant="compact"
                    label="Tải video"
                  />

                  <button
                    type="button"
                    onClick={() => onSelectVideo(item.videoId)}
                    className="flex items-center gap-1 rounded-lg bg-zinc-800 px-3 py-1.5 text-xs font-medium text-zinc-100 hover:bg-emerald-500 hover:text-zinc-950"
                  >
                    <Eye className="h-3.5 w-3.5" />
                    Xem chi tiết
                  </button>

                  <button
                    type="button"
                    onClick={() => handleDelete(item.videoId)}
                    title="Xóa khỏi lịch sử"
                    className="rounded-lg p-1.5 text-zinc-500 hover:bg-zinc-800 hover:text-rose-400"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
