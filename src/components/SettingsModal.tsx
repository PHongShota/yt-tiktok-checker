"use client";

import { useEffect, useState } from "react";
import { Check, ExternalLink, KeyRound, Loader2, Save, Trash2, X } from "lucide-react";
import type { AppSettingsPublic, SearchMode } from "@/lib/types";

interface SettingsModalProps {
  open: boolean;
  settings: AppSettingsPublic | null;
  onClose: () => void;
  onSaved: (updated: AppSettingsPublic) => void;
}

const SEARCH_MODE_OPTIONS: {
  id: SearchMode;
  title: string;
  badge?: string;
  desc: string;
}[] = [
  {
    id: "apify",
    title: "Apify (TikTok trực tiếp)",
    badge: "Bắt cả clip mới & OCR",
    desc: "Tìm thẳng bên trong TikTok, trả kèm lượt xem & ngày đăng từng clip.",
  },
  {
    id: "apify_serper",
    title: "Apify + Serper (Quét kép)",
    badge: "Độ phủ cao nhất",
    desc: "Chạy song song cả tìm kiếm trong TikTok (Apify) lẫn Google (Serper).",
  },
  {
    id: "serper",
    title: "Serper.dev (Google)",
    desc: "Nhanh (~1s), lọc site:tiktok.com trên Google (2.500 query free).",
  },
  {
    id: "gemini_grounding",
    title: "Gemini Grounding",
    desc: "Chỉ cần duy nhất Gemini API Key, không cần thêm tài khoản ngoài.",
  },
];

export function SettingsModal({ open, settings, onClose, onSaved }: SettingsModalProps) {
  const [geminiApiKey, setGeminiApiKey] = useState("");
  const [apifyApiToken, setApifyApiToken] = useState("");
  const [clearApifyToken, setClearApifyToken] = useState(false);
  const [serperApiKey, setSerperApiKey] = useState("");
  const [clearSerperKey, setClearSerperKey] = useState(false);
  const [youtubeApiKey, setYoutubeApiKey] = useState("");
  const [clearYoutubeApiKey, setClearYoutubeApiKey] = useState(false);
  const [searchMode, setSearchMode] = useState<SearchMode>("apify");
  const [earlyExit, setEarlyExit] = useState(false);
  const [useCache, setUseCache] = useState(true);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ type: "ok" | "err"; text: string } | null>(null);

  useEffect(() => {
    if (open && settings) {
      setGeminiApiKey("");
      setApifyApiToken("");
      setClearApifyToken(false);
      setSerperApiKey("");
      setClearSerperKey(false);
      setYoutubeApiKey("");
      setClearYoutubeApiKey(false);
      setSearchMode(settings.searchMode);
      setEarlyExit(settings.earlyExit);
      setUseCache(settings.useCache);
      setMessage(null);
    }
  }, [open, settings]);

  if (!open) return null;

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setMessage(null);

    try {
      const res = await fetch("/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          geminiApiKey: geminiApiKey.trim() || undefined,
          apifyApiToken: apifyApiToken.trim() || undefined,
          clearApifyToken,
          serperApiKey: serperApiKey.trim() || undefined,
          clearSerperKey,
          youtubeApiKey: youtubeApiKey.trim() || undefined,
          clearYoutubeApiKey,
          searchMode,
          earlyExit,
          useCache,
        }),
      });

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || "Lưu cài đặt thất bại.");
      }

      onSaved(data as AppSettingsPublic);
      setGeminiApiKey("");
      setApifyApiToken("");
      setClearApifyToken(false);
      setSerperApiKey("");
      setClearSerperKey(false);
      setYoutubeApiKey("");
      setClearYoutubeApiKey(false);
      setMessage({ type: "ok", text: "Đã lưu vào file .env.local và áp dụng ngay!" });
    } catch (err) {
      setMessage({
        type: "err",
        text: err instanceof Error ? err.message : "Lỗi không xác định.",
      });
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center overflow-y-auto bg-black/75 p-4 backdrop-blur-sm">
      <div className="my-auto w-full max-w-2xl rounded-2xl border border-zinc-800 bg-zinc-900 shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-zinc-800 px-5 py-4">
          <div className="flex items-center gap-2">
            <KeyRound className="h-5 w-5 text-emerald-400" />
            <div>
              <h2 className="text-base font-semibold text-zinc-100">
                Cài đặt API Key & Chế độ quét
              </h2>
              <p className="text-xs text-zinc-400">
                Lưu trực tiếp vào <code className="rounded bg-zinc-800 px-1 py-0.5 text-zinc-300">.env.local</code> trên máy bạn
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Form */}
        <form onSubmit={handleSave} className="space-y-4 p-5">
          {/* Gemini API Key */}
          <div>
            <div className="mb-1.5 flex items-center justify-between">
              <label className="text-xs font-semibold uppercase tracking-wider text-zinc-300">
                Gemini API Key <span className="text-rose-400">*</span>
              </label>
              <a
                href="https://aistudio.google.com/apikey"
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-center gap-1 text-xs text-emerald-400 hover:underline"
              >
                Lấy key miễn phí <ExternalLink className="h-3 w-3" />
              </a>
            </div>
            <input
              type="password"
              value={geminiApiKey}
              onChange={(e) => setGeminiApiKey(e.target.value)}
              placeholder={
                settings?.hasGeminiKey
                  ? `Đang dùng: ${settings.geminiKeyMasked} (để trống nếu giữ nguyên)`
                  : "Dán Gemini API Key (AIza...)"
              }
              className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-500 focus:border-emerald-500 focus:outline-none"
            />
            {settings?.hasGeminiKey && (
              <p className="mt-1 flex items-center gap-1 text-xs text-emerald-400">
                <Check className="h-3 w-3" /> Đã cấu hình ({settings.geminiKeyMasked})
              </p>
            )}
          </div>

          {/* Apify API Token (TikTok Direct Search) */}
          <div>
            <div className="mb-1.5 flex items-center justify-between">
              <label className="text-xs font-semibold uppercase tracking-wider text-zinc-300">
                Apify API Token <span className="text-pink-400">(Quét trực tiếp trong TikTok)</span>
              </label>
              <a
                href="https://console.apify.com/account/integrations"
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-center gap-1 text-xs text-pink-400 hover:underline"
              >
                Lấy token ($5/tháng miễn phí) <ExternalLink className="h-3 w-3" />
              </a>
            </div>
            <div className="flex gap-2">
              <input
                type="password"
                value={apifyApiToken}
                onChange={(e) => {
                  setApifyApiToken(e.target.value);
                  setClearApifyToken(false);
                }}
                placeholder={
                  settings?.hasApifyToken && !clearApifyToken
                    ? `Đang dùng: ${settings.apifyTokenMasked} (để trống nếu giữ nguyên)`
                    : "Dán Apify Personal API Token (apify_api_...)"
                }
                className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-500 focus:border-pink-500 focus:outline-none"
              />
              {settings?.hasApifyToken && !clearApifyToken && (
                <button
                  type="button"
                  onClick={() => {
                    setApifyApiToken("");
                    setClearApifyToken(true);
                  }}
                  title="Xóa Apify API Token"
                  className="rounded-lg border border-zinc-700 bg-zinc-950 px-3 text-zinc-400 hover:border-rose-500/60 hover:text-rose-400"
                >
                  <Trash2 className="h-4 w-4" />
                </button>
              )}
            </div>
            {clearApifyToken ? (
              <p className="mt-1 text-xs text-amber-400">
                Sẽ xóa Apify Token khi bấm Lưu.
              </p>
            ) : settings?.hasApifyToken ? (
              <p className="mt-1 flex items-center gap-1 text-xs text-pink-400">
                <Check className="h-3 w-3" /> Đã cấu hình ({settings.apifyTokenMasked}) — dùng actor clockworks/tiktok-scraper
              </p>
            ) : (
              <p className="mt-1 text-xs text-zinc-500">
                Dùng để tìm thẳng bên trong TikTok (bắt được clip mới đăng & clip ghi chữ lên màn hình).
              </p>
            )}
          </div>

          {/* Serper API Key */}
          <div>
            <div className="mb-1.5 flex items-center justify-between">
              <label className="text-xs font-semibold uppercase tracking-wider text-zinc-300">
                Serper.dev API Key <span className="text-zinc-500">(Tìm Google • Tùy chọn)</span>
              </label>
              <a
                href="https://serper.dev/"
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-center gap-1 text-xs text-cyan-400 hover:underline"
              >
                2.500 query miễn phí <ExternalLink className="h-3 w-3" />
              </a>
            </div>
            <div className="flex gap-2">
              <input
                type="password"
                value={serperApiKey}
                onChange={(e) => {
                  setSerperApiKey(e.target.value);
                  setClearSerperKey(false);
                }}
                placeholder={
                  settings?.hasSerperKey && !clearSerperKey
                    ? `Đang dùng: ${settings.serperKeyMasked} (để trống nếu giữ nguyên)`
                    : "Dán Serper API Key (nếu muốn quét thêm qua Google)"
                }
                className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-500 focus:border-cyan-500 focus:outline-none"
              />
              {settings?.hasSerperKey && !clearSerperKey && (
                <button
                  type="button"
                  onClick={() => {
                    setSerperApiKey("");
                    setClearSerperKey(true);
                  }}
                  title="Xóa Serper API Key"
                  className="rounded-lg border border-zinc-700 bg-zinc-950 px-3 text-zinc-400 hover:border-rose-500/60 hover:text-rose-400"
                >
                  <Trash2 className="h-4 w-4" />
                </button>
              )}
            </div>
            {clearSerperKey ? (
              <p className="mt-1 text-xs text-amber-400">
                Sẽ xóa Serper Key khi bấm Lưu.
              </p>
            ) : settings?.hasSerperKey ? (
              <p className="mt-1 flex items-center gap-1 text-xs text-cyan-400">
                <Check className="h-3 w-3" /> Đã cấu hình ({settings.serperKeyMasked})
              </p>
            ) : null}
          </div>

          {/* YouTube Data API v3 Key */}
          <div>
            <div className="mb-1.5 flex items-center justify-between">
              <label className="text-xs font-semibold uppercase tracking-wider text-zinc-300">
                YouTube Data API Key <span className="text-red-400">(Khuyên dùng trên Render)</span>
              </label>
              <a
                href="https://console.cloud.google.com/apis/library/youtube.googleapis.com"
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-center gap-1 text-xs text-red-400 hover:underline"
              >
                Miễn phí 10.000 lượt/ngày <ExternalLink className="h-3 w-3" />
              </a>
            </div>
            <div className="flex gap-2">
              <input
                type="password"
                value={youtubeApiKey}
                onChange={(e) => {
                  setYoutubeApiKey(e.target.value);
                  setClearYoutubeApiKey(false);
                }}
                placeholder={
                  settings?.hasYoutubeApiKey && !clearYoutubeApiKey
                    ? `Đang dùng: ${settings.youtubeApiKeyMasked} (để trống nếu giữ nguyên)`
                    : "Dán YouTube Data API v3 Key (AIza...)"
                }
                className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-500 focus:border-red-500 focus:outline-none"
              />
              {settings?.hasYoutubeApiKey && !clearYoutubeApiKey && (
                <button
                  type="button"
                  onClick={() => {
                    setYoutubeApiKey("");
                    setClearYoutubeApiKey(true);
                  }}
                  title="Xóa YouTube API Key"
                  className="rounded-lg border border-zinc-700 bg-zinc-950 px-3 text-zinc-400 hover:border-rose-500/60 hover:text-rose-400"
                >
                  <Trash2 className="h-4 w-4" />
                </button>
              )}
            </div>
            {clearYoutubeApiKey ? (
              <p className="mt-1 text-xs text-amber-400">
                Sẽ xóa YouTube API Key khi bấm Lưu.
              </p>
            ) : settings?.hasYoutubeApiKey ? (
              <p className="mt-1 flex items-center gap-1 text-xs text-red-400">
                <Check className="h-3 w-3" /> Đã cấu hình ({settings.youtubeApiKeyMasked}) — luôn lấy đủ ngày đăng & lượt xem trên Cloud
              </p>
            ) : (
              <p className="mt-1 text-xs text-zinc-500">
                Giúp lấy chuẩn 100% ngày đăng, lượt xem & mô tả YouTube khi chạy trên Render (cũng có thể đặt ở biến môi trường YOUTUBE_API_KEY).
              </p>
            )}
          </div>

          {/* Search Mode */}
          <div>
            <label className="mb-1.5 block text-xs font-semibold uppercase tracking-wider text-zinc-300">
              Chế độ tìm kiếm TikTok
            </label>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {SEARCH_MODE_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setSearchMode(opt.id)}
                  className={`rounded-xl border p-3 text-left transition ${
                    searchMode === opt.id
                      ? "border-emerald-500 bg-emerald-500/10 text-zinc-100"
                      : "border-zinc-800 bg-zinc-950 text-zinc-400 hover:border-zinc-700"
                  }`}
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-sm font-semibold">{opt.title}</span>
                    {opt.badge && (
                      <span className="rounded bg-pink-500/20 px-1.5 py-0.5 text-[10px] font-medium text-pink-300">
                        {opt.badge}
                      </span>
                    )}
                  </div>
                  <div className="mt-0.5 text-xs text-zinc-400">{opt.desc}</div>
                </button>
              ))}
            </div>
          </div>

          {/* Toggles */}
          <div className="space-y-3 rounded-xl border border-zinc-800 bg-zinc-950/60 p-3.5">
            <label className="flex cursor-pointer items-start gap-3">
              <input
                type="checkbox"
                checked={useCache}
                onChange={(e) => setUseCache(e.target.checked)}
                className="mt-0.5 h-4 w-4 rounded border-zinc-600 bg-zinc-900 accent-emerald-500"
              />
              <div>
                <div className="text-sm font-medium text-zinc-200">
                  Tự dùng kết quả Cache khi dán lại link cũ (0 API call)
                </div>
                <div className="text-xs text-zinc-400">
                  Vẫn có nút &ldquo;Quét lại&rdquo; riêng nếu bạn muốn kiểm tra mới.
                </div>
              </div>
            </label>

            <label className="flex cursor-pointer items-start gap-3">
              <input
                type="checkbox"
                checked={earlyExit}
                onChange={(e) => setEarlyExit(e.target.checked)}
                className="mt-0.5 h-4 w-4 rounded border-zinc-600 bg-zinc-900 accent-emerald-500"
              />
              <div>
                <div className="text-sm font-medium text-zinc-200">
                  Bật Early-Exit (Tiết kiệm credit Serper)
                </div>
                <div className="text-xs text-zinc-400">
                  Dừng quét sớm các lớp 2–4 trên Google nếu Lớp 1 đã tìm thấy clip khớp rõ ràng.
                </div>
              </div>
            </label>
          </div>

          {message && (
            <div
              className={`rounded-lg border px-3 py-2 text-xs ${
                message.type === "ok"
                  ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-300"
                  : "border-rose-500/40 bg-rose-500/10 text-rose-300"
              }`}
            >
              {message.text}
            </div>
          )}

          {/* Footer */}
          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-zinc-700 px-4 py-2 text-xs font-medium text-zinc-300 hover:bg-zinc-800"
            >
              Đóng
            </button>
            <button
              type="submit"
              disabled={saving}
              className="flex items-center gap-1.5 rounded-lg bg-emerald-500 px-4 py-2 text-xs font-semibold text-zinc-950 transition hover:bg-emerald-400 disabled:opacity-50"
            >
              {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
              Lưu vào .env.local
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
