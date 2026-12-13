"use client";

import { History, Radar, Settings, ShieldAlert, CheckCircle2 } from "lucide-react";
import type { AppSettingsPublic } from "@/lib/types";

interface HeaderProps {
  settings: AppSettingsPublic | null;
  stats: {
    total: number;
    notFound: number;
    suspectedReup: number;
    officialTikTok: number;
  };
  activeTab: "scanner" | "history";
  onTabChange: (tab: "scanner" | "history") => void;
  onOpenSettings: () => void;
}

export function Header({
  settings,
  stats,
  activeTab,
  onTabChange,
  onOpenSettings,
}: HeaderProps) {
  const ready = Boolean(settings?.hasGeminiKey);

  return (
    <header className="sticky top-0 z-30 border-b border-zinc-800/90 bg-zinc-950/90 backdrop-blur-md">
      <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-4 py-3">
        {/* Brand */}
        <div className="flex items-center gap-3">
          <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-gradient-to-br from-emerald-500 to-cyan-500 text-zinc-950 shadow-lg shadow-emerald-500/20">
            <Radar className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-base font-bold tracking-tight text-zinc-100">
              YT → TikTok Reup Checker
            </h1>
            <p className="text-xs text-zinc-400">
              Quét 4 lớp từ khóa • Đèn Giao Thông kiểm duyệt • Local SQLite
            </p>
          </div>
        </div>

        {/* Navigation & Actions */}
        <div className="flex items-center gap-2">
          {/* Quick stats pill */}
          <div className="hidden items-center gap-3 rounded-lg border border-zinc-800 bg-zinc-900/70 px-3 py-1.5 text-xs md:flex">
            <span className="text-zinc-400">
              Đã quét: <strong className="text-zinc-100">{stats.total}</strong>
            </span>
            <span className="h-3 w-px bg-zinc-800" />
            <span className="text-emerald-400">
              Sạch trùng: <strong>{stats.notFound}</strong>
            </span>
            <span className="text-amber-400">
              Nghi trùng: <strong>{stats.suspectedReup}</strong>
            </span>
            <span className="text-violet-400">
              Chính chủ: <strong>{stats.officialTikTok}</strong>
            </span>
          </div>

          {/* Tab toggle */}
          <div className="flex rounded-lg border border-zinc-800 bg-zinc-900 p-0.5 text-xs font-medium">
            <button
              type="button"
              onClick={() => onTabChange("scanner")}
              className={`flex items-center gap-1.5 rounded-md px-3 py-1.5 transition ${
                activeTab === "scanner"
                  ? "bg-zinc-800 text-zinc-100 shadow-sm"
                  : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              <Radar className="h-3.5 w-3.5" />
              Kiểm tra
            </button>
            <button
              type="button"
              onClick={() => onTabChange("history")}
              className={`flex items-center gap-1.5 rounded-md px-3 py-1.5 transition ${
                activeTab === "history"
                  ? "bg-zinc-800 text-zinc-100 shadow-sm"
                  : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              <History className="h-3.5 w-3.5" />
              Lịch sử ({stats.total})
            </button>
          </div>

          {/* Settings button */}
          <button
            type="button"
            onClick={onOpenSettings}
            className={`flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition ${
              ready
                ? "border-zinc-700 bg-zinc-900 text-zinc-200 hover:border-zinc-600 hover:bg-zinc-800"
                : "border-amber-500/50 bg-amber-500/10 text-amber-300 hover:bg-amber-500/20"
            }`}
          >
            {ready ? (
              <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
            ) : (
              <ShieldAlert className="h-3.5 w-3.5 text-amber-400" />
            )}
            <Settings className="h-3.5 w-3.5" />
            <span>{ready ? "Cài đặt" : "Nhập API Key"}</span>
          </button>
        </div>
      </div>
    </header>
  );
}
