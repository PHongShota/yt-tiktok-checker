"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { AlertCircle, CheckCircle2, Loader2, Sparkles } from "lucide-react";
import { Header } from "@/components/Header";
import { HistoryPanel } from "@/components/HistoryPanel";
import { QuickDownloadPanel } from "@/components/QuickDownloadPanel";
import { ResultCard } from "@/components/ResultCard";
import { SettingsModal } from "@/components/SettingsModal";
import { UrlInputPanel } from "@/components/UrlInputPanel";
import type { AppSettingsPublic, CheckResult, StreamEvent } from "@/lib/types";

interface QueueItemState {
  index: number;
  input: string;
  videoId: string | null;
  status: "pending" | "running" | "done" | "error";
  message: string;
}

export default function HomePage() {
  const [settings, setSettings] = useState<AppSettingsPublic | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<"scanner" | "history">("scanner");
  const [historyRefreshSignal, setHistoryRefreshSignal] = useState(0);

  const [stats, setStats] = useState({
    total: 0,
    notFound: 0,
    suspectedReup: 0,
    officialTikTok: 0,
  });

  const [isRunning, setIsRunning] = useState(false);
  const [queue, setQueue] = useState<QueueItemState[]>([]);
  const [results, setResults] = useState<CheckResult[]>([]);
  const [globalError, setGlobalError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const loadSettings = useCallback(async () => {
    try {
      const res = await fetch("/api/settings");
      if (!res.ok) return;
      const data = (await res.json()) as AppSettingsPublic;
      setSettings(data);
    } catch {
      // ignore
    }
  }, []);

  const loadStats = useCallback(async () => {
    try {
      const res = await fetch("/api/history?limit=1");
      if (!res.ok) return;
      const data = (await res.json()) as {
        stats?: {
          total: number;
          notFound: number;
          suspectedReup: number;
          officialTikTok: number;
        };
      };
      if (data.stats) setStats(data.stats);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    void loadSettings();
    void loadStats();
  }, [loadSettings, loadStats]);

  function handleCancelCheck() {
    abortRef.current?.abort();
    abortRef.current = null;
    setIsRunning(false);
    setQueue((prev) =>
      prev.map((q) =>
        q.status === "running" || q.status === "pending"
          ? { ...q, status: "error", message: "Đã dừng theo yêu cầu." }
          : q
      )
    );
  }

  async function handleStartCheck(rawInput: string, forceRecheck: boolean) {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setGlobalError(null);
    setActiveTab("scanner");
    setIsRunning(true);
    setQueue([]);

    try {
      const res = await fetch("/api/check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rawInput, forceRecheck }),
        signal: controller.signal,
      });

      if (!res.ok) {
        const errData = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(errData.error || `Yêu cầu thất bại (HTTP ${res.status})`);
      }

      if (!res.body) {
        throw new Error("Trình duyệt không hỗ trợ streaming response.");
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder("utf-8");
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const parts = buffer.split("\n\n");
        buffer = parts.pop() ?? "";

        for (const chunk of parts) {
          const line = chunk
            .split("\n")
            .find((l) => l.startsWith("data: "));
          if (!line) continue;

          const event = JSON.parse(line.slice(6)) as StreamEvent;

          if (event.type === "batch_start") {
            setQueue(
              event.items.map((item) => ({
                index: item.index,
                input: item.input,
                videoId: item.videoId,
                status: "pending",
                message: "Đang chờ lượt...",
              }))
            );
          } else if (event.type === "item_progress") {
            setQueue((prev) =>
              prev.map((q) =>
                q.index === event.index
                  ? { ...q, status: "running", message: event.message }
                  : q
              )
            );
          } else if (event.type === "item_complete") {
            setQueue((prev) =>
              prev.map((q) =>
                q.index === event.index
                  ? {
                      ...q,
                      status: "done",
                      message: event.result.fromCache
                        ? "Đã tải từ Cache (0 API)"
                        : "Hoàn tất!",
                    }
                  : q
              )
            );
            setResults((prev) => [
              event.result,
              ...prev.filter((r) => r.videoId !== event.result.videoId),
            ]);
          } else if (event.type === "item_error") {
            setQueue((prev) =>
              prev.map((q) =>
                q.index === event.index
                  ? { ...q, status: "error", message: event.error }
                  : q
              )
            );
          } else if (event.type === "batch_done") {
            setHistoryRefreshSignal((s) => s + 1);
            void loadStats();
          }
        }
      }
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        // User manually stopped scan
      } else {
        setGlobalError(err instanceof Error ? err.message : "Đã xảy ra lỗi khi quét.");
      }
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      setIsRunning(false);
    }
  }

  async function handleLoadCachedResult(videoId: string) {
    setGlobalError(null);
    try {
      const res = await fetch(`/api/history?videoId=${encodeURIComponent(videoId)}`);
      if (!res.ok) return;
      const data = (await res.json()) as { result?: CheckResult };
      if (data.result) {
        setResults((prev) => [
          data.result!,
          ...prev.filter((r) => r.videoId !== data.result!.videoId),
        ]);
        setActiveTab("scanner");
      }
    } catch {
      // ignore
    }
  }

  return (
    <div className="min-h-screen bg-zinc-950 text-zinc-100">
      <Header
        settings={settings}
        stats={stats}
        activeTab={activeTab}
        onTabChange={setActiveTab}
        onOpenSettings={() => setSettingsOpen(true)}
      />

      <main className="mx-auto max-w-7xl space-y-5 px-4 py-5">
        {/* Banner nhắc nhập Gemini API key nếu chưa có */}
        {settings && !settings.hasGeminiKey && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-xs text-amber-200">
            <div className="flex items-center gap-2">
              <AlertCircle className="h-4 w-4 shrink-0 text-amber-400" />
              <span>
                Bạn chưa nhập <strong>Gemini API Key</strong>. Hãy mở Cài đặt để dán key (lưu trực tiếp vào{" "}
                <code>.env.local</code>) trước khi bắt đầu quét.
              </span>
            </div>
            <button
              type="button"
              onClick={() => setSettingsOpen(true)}
              className="rounded-lg bg-amber-400 px-3 py-1.5 font-semibold text-zinc-950 hover:bg-amber-300"
            >
              Mở Cài đặt ngay
            </button>
          </div>
        )}

        {activeTab === "scanner" ? (
          <>
            <UrlInputPanel
              isRunning={isRunning}
              onStartCheck={handleStartCheck}
              onLoadCachedResult={handleLoadCachedResult}
            />

            <QuickDownloadPanel />

            {globalError && (
              <div className="flex items-center gap-2 rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-3 text-xs text-rose-200">
                <AlertCircle className="h-4 w-4 shrink-0 text-rose-400" />
                <span>{globalError}</span>
              </div>
            )}

            {/* Live Batch Queue Progress */}
            {queue.length > 0 && (
              <section className="rounded-2xl border border-zinc-800 bg-zinc-900/60 p-3.5">
                <div className="mb-2 flex items-center justify-between text-xs">
                  <span className="font-semibold text-zinc-200">
                    Tiến độ xử lý ({queue.filter((q) => q.status === "done").length}/{queue.length})
                  </span>
                  {isRunning ? (
                    <button
                      type="button"
                      onClick={handleCancelCheck}
                      className="rounded-md border border-rose-500/40 bg-rose-500/15 px-2.5 py-1 font-medium text-rose-300 hover:bg-rose-500/25"
                    >
                      Dừng quét
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setQueue([])}
                      className="text-zinc-400 hover:text-zinc-200"
                    >
                      Ẩn danh sách
                    </button>
                  )}
                </div>
                <div className="space-y-1.5">
                  {queue.map((item) => (
                    <div
                      key={item.index}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-800/80 bg-zinc-950/70 px-3 py-2 text-xs"
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        {item.status === "running" && (
                          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-emerald-400" />
                        )}
                        {item.status === "done" && (
                          <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                        )}
                        {item.status === "error" && (
                          <AlertCircle className="h-3.5 w-3.5 shrink-0 text-rose-400" />
                        )}
                        {item.status === "pending" && (
                          <span className="h-2.5 w-2.5 shrink-0 rounded-full bg-zinc-600" />
                        )}
                        <span className="max-w-[300px] truncate font-mono text-zinc-300">
                          {item.videoId ?? item.input}
                        </span>
                      </div>
                      <span
                        className={`text-right ${
                          item.status === "error"
                            ? "text-rose-300"
                            : item.status === "done"
                              ? "text-emerald-300"
                              : "text-zinc-400"
                        }`}
                      >
                        {item.message}
                      </span>
                    </div>
                  ))}
                </div>
              </section>
            )}

            {/* Results Feed */}
            {results.length === 0 && !isRunning ? (
              <div className="rounded-2xl border border-dashed border-zinc-800 bg-zinc-900/30 px-6 py-16 text-center">
                <Sparkles className="mx-auto mb-3 h-8 w-8 text-emerald-400/70" />
                <h3 className="text-base font-semibold text-zinc-200">
                  Sẵn sàng quét kèo YouTube → TikTok
                </h3>
                <p className="mx-auto mt-1 max-w-lg text-xs leading-relaxed text-zinc-400">
                  Dán 1 hoặc nhiều link YouTube vào ô phía trên. Hệ thống sẽ tự động lấy transcript,
                  sinh bộ từ khóa 4 lớp, chấm Đèn Giao Thông kiểm duyệt và đối chiếu clip TikTok
                  không dính CAPTCHA.
                </p>
              </div>
            ) : (
              <section className="space-y-4">
                {results.map((res) => (
                  <ResultCard
                    key={res.videoId}
                    result={res}
                    isRunning={isRunning}
                    onRecheck={(url) => void handleStartCheck(url, true)}
                  />
                ))}
              </section>
            )}
          </>
        ) : (
          <HistoryPanel
            refreshSignal={historyRefreshSignal}
            onSelectVideo={handleLoadCachedResult}
            onHistoryChanged={() => void loadStats()}
          />
        )}
      </main>

      <SettingsModal
        open={settingsOpen}
        settings={settings}
        onClose={() => setSettingsOpen(false)}
        onSaved={(updated) => setSettings(updated)}
      />
    </div>
  );
}
