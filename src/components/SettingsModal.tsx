"use client";

import { useEffect, useState } from "react";
import { Check, Copy, Cookie, ExternalLink, KeyRound, Loader2, Save, Trash2, Upload, X } from "lucide-react";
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

const APIFY_SLOT_COUNT = 8;

export function SettingsModal({ open, settings, onClose, onSaved }: SettingsModalProps) {
  const [geminiApiKey, setGeminiApiKey] = useState("");
  const [apifyInputs, setApifyInputs] = useState<string[]>(() => Array(APIFY_SLOT_COUNT).fill(""));
  const [apifyClears, setApifyClears] = useState<boolean[]>(() => Array(APIFY_SLOT_COUNT).fill(false));
  const [showBulkPaste, setShowBulkPaste] = useState(false);
  const [bulkApifyText, setBulkApifyText] = useState("");
  const [serperApiKey, setSerperApiKey] = useState("");
  const [clearSerperKey, setClearSerperKey] = useState(false);
  const [youtubeApiKey, setYoutubeApiKey] = useState("");
  const [clearYoutubeApiKey, setClearYoutubeApiKey] = useState(false);
  const [youtubeCookies, setYoutubeCookies] = useState("");
  const [clearYoutubeCookies, setClearYoutubeCookies] = useState(false);
  const [copiedCookiesB64, setCopiedCookiesB64] = useState(false);
  const [searchMode, setSearchMode] = useState<SearchMode>("apify");
  const [earlyExit, setEarlyExit] = useState(false);
  const [useCache, setUseCache] = useState(true);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ type: "ok" | "err"; text: string } | null>(null);

  useEffect(() => {
    if (open && settings) {
      setGeminiApiKey("");
      setApifyInputs(Array(APIFY_SLOT_COUNT).fill(""));
      setApifyClears(Array(APIFY_SLOT_COUNT).fill(false));
      setShowBulkPaste(false);
      setBulkApifyText("");
      setSerperApiKey("");
      setClearSerperKey(false);
      setYoutubeApiKey("");
      setClearYoutubeApiKey(false);
      setYoutubeCookies("");
      setClearYoutubeCookies(false);
      setCopiedCookiesB64(false);
      setSearchMode(settings.searchMode);
      setEarlyExit(settings.earlyExit);
      setUseCache(settings.useCache);
      setMessage(null);
    }
  }, [open, settings]);

  if (!open) return null;

  function handleApplyBulkPaste() {
    const tokens = bulkApifyText
      .split(/[\r\n,]+/)
      .map((t) => t.trim())
      .filter(Boolean)
      .slice(0, APIFY_SLOT_COUNT);
    if (tokens.length === 0) return;

    setApifyInputs((prev) => {
      const next = [...prev];
      tokens.forEach((tok, idx) => {
        next[idx] = tok;
      });
      return next;
    });
    setApifyClears((prev) => {
      const next = [...prev];
      tokens.forEach((_, idx) => {
        next[idx] = false;
      });
      return next;
    });
    setBulkApifyText("");
    setShowBulkPaste(false);
  }

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setMessage(null);

    try {
      const apifyTokenSlots = apifyInputs.map((val, idx) => ({
        slot: idx + 1,
        token: val.trim() || undefined,
        clear: apifyClears[idx] || undefined,
      }));

      const res = await fetch("/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          geminiApiKey: geminiApiKey.trim() || undefined,
          apifyTokenSlots,
          serperApiKey: serperApiKey.trim() || undefined,
          clearSerperKey,
          youtubeApiKey: youtubeApiKey.trim() || undefined,
          clearYoutubeApiKey,
          youtubeCookies: youtubeCookies.trim() || undefined,
          clearYoutubeCookies,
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
      setApifyInputs(Array(APIFY_SLOT_COUNT).fill(""));
      setApifyClears(Array(APIFY_SLOT_COUNT).fill(false));
      setSerperApiKey("");
      setClearSerperKey(false);
      setYoutubeApiKey("");
      setClearYoutubeApiKey(false);
      setYoutubeCookies("");
      setClearYoutubeCookies(false);
      setMessage({ type: "ok", text: "Đã lưu vào file .env.local và kích hoạt xoay vòng key ngay!" });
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

          {/* Apify API Token Pool (8 tài khoản tự động xoay vòng khi hết $5) */}
          <div className="rounded-xl border border-pink-500/25 bg-zinc-950/60 p-3.5">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <label className="text-xs font-semibold uppercase tracking-wider text-zinc-200">
                  Apify API Tokens <span className="text-pink-400">(Tối đa 8 tài khoản • Tự đổi key khi hết $5)</span>
                </label>
                <span className="rounded-full bg-pink-500/15 px-2 py-0.5 text-[10px] font-semibold text-pink-300">
                  {settings?.apifyTokenCount ?? 0}/8 key đang bật
                </span>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setShowBulkPaste((v) => !v)}
                  className="rounded-md border border-pink-500/40 bg-pink-500/10 px-2 py-0.5 text-[11px] font-medium text-pink-300 hover:bg-pink-500/20"
                >
                  {showBulkPaste ? "Đóng dán nhanh" : "Dán nhanh 8 key"}
                </button>
                <a
                  href="https://console.apify.com/account/integrations"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex items-center gap-1 text-xs text-pink-400 hover:underline"
                >
                  Lấy token <ExternalLink className="h-3 w-3" />
                </a>
              </div>
            </div>

            {showBulkPaste && (
              <div className="mb-3 space-y-2 rounded-lg border border-pink-500/30 bg-zinc-900 p-2.5">
                <textarea
                  rows={4}
                  value={bulkApifyText}
                  onChange={(e) => setBulkApifyText(e.target.value)}
                  placeholder={"Dán danh sách token Apify (mỗi dòng 1 key, tối đa 8 dòng):\napify_api_xxx1\napify_api_xxx2\n..."}
                  className="w-full rounded-md border border-zinc-700 bg-zinc-950 p-2 font-mono text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-pink-500 focus:outline-none"
                />
                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={handleApplyBulkPaste}
                    className="rounded-md bg-pink-500 px-3 py-1 text-xs font-semibold text-zinc-950 hover:bg-pink-400"
                  >
                    Điền vào 8 ô bên dưới
                  </button>
                </div>
              </div>
            )}

            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {Array.from({ length: APIFY_SLOT_COUNT }, (_, idx) => {
                const slotNum = idx + 1;
                const serverSlot = settings?.apifyTokenSlots?.[idx];
                const hasSaved = Boolean(serverSlot?.hasToken) && !apifyClears[idx];
                return (
                  <div key={slotNum} className="space-y-0.5">
                    <div className="flex items-center gap-1.5">
                      <span
                        className={`inline-flex h-6 w-11 shrink-0 items-center justify-center rounded-md text-[11px] font-bold ${
                          hasSaved || apifyInputs[idx].trim()
                            ? "bg-pink-500/20 text-pink-300"
                            : "bg-zinc-800 text-zinc-400"
                        }`}
                      >
                        Key #{slotNum}
                      </span>
                      <input
                        type="password"
                        value={apifyInputs[idx]}
                        onChange={(e) => {
                          const v = e.target.value;
                          setApifyInputs((prev) => {
                            const next = [...prev];
                            next[idx] = v;
                            return next;
                          });
                          setApifyClears((prev) => {
                            const next = [...prev];
                            next[idx] = false;
                            return next;
                          });
                        }}
                        placeholder={
                          apifyClears[idx]
                            ? "Sẽ xóa khi bấm Lưu..."
                            : hasSaved
                              ? `Đang dùng: ${serverSlot?.masked}`
                              : `apify_api_... (tài khoản #${slotNum})`
                        }
                        className="min-w-0 flex-1 rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-pink-500 focus:outline-none"
                      />
                      {hasSaved && (
                        <button
                          type="button"
                          onClick={() => {
                            setApifyInputs((prev) => {
                              const next = [...prev];
                              next[idx] = "";
                              return next;
                            });
                            setApifyClears((prev) => {
                              const next = [...prev];
                              next[idx] = true;
                              return next;
                            });
                          }}
                          title={`Xóa Key #${slotNum}`}
                          className="rounded-lg border border-zinc-700 bg-zinc-950 p-1.5 text-zinc-400 hover:border-rose-500/60 hover:text-rose-400"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>

            <p className="mt-2 text-[11px] leading-relaxed text-zinc-400">
              Khi Key #1 hết hạn mức $5/tháng, hệ thống tự đánh dấu và nhảy thẳng sang Key #2 → #8.
              Trên Render có thể đặt cố định bằng biến{" "}
              <code className="rounded bg-zinc-800 px-1 text-zinc-300">APIFY_API_TOKEN</code> và{" "}
              <code className="rounded bg-zinc-800 px-1 text-zinc-300">APIFY_API_TOKEN_2..8</code> để không bị mất khi server khởi động lại.
            </p>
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

          {/* YouTube Cookies (Vượt chặn tải video trên Render) */}
          <div className="space-y-2 rounded-xl border border-amber-500/25 bg-zinc-950/60 p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <Cookie className="h-4 w-4 text-amber-400" />
                <label className="text-sm font-medium text-zinc-200">
                  YOUTUBE_COOKIES (Vượt chặn tải video YouTube trên Render)
                </label>
              </div>
              {settings?.hasYoutubeCookies && !clearYoutubeCookies ? (
                <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-300">
                  <Check className="h-3 w-3" />
                  Đã nạp ({settings.youtubeCookiesSource === "env" ? "Render ENV" : "data/cookies.txt"})
                </span>
              ) : (
                <span className="rounded-full bg-zinc-800 px-2 py-0.5 text-[11px] text-zinc-400">
                  Chưa có
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-xs font-medium text-zinc-200 hover:border-amber-400/60 hover:text-amber-200">
                <Upload className="h-3.5 w-3.5" />
                Chọn file cookies.txt
                <input
                  type="file"
                  accept=".txt,text/plain"
                  className="hidden"
                  onChange={(ev) => {
                    const file = ev.target.files?.[0];
                    if (!file) return;
                    const reader = new FileReader();
                    reader.onload = () => {
                      const txt = String(reader.result || "").trim();
                      if (txt) {
                        setYoutubeCookies(txt);
                        setClearYoutubeCookies(false);
                      }
                    };
                    reader.readAsText(file);
                    ev.target.value = "";
                  }}
                />
              </label>

              {youtubeCookies.trim().length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    try {
                      const bytes = new TextEncoder().encode(youtubeCookies.trim());
                      let bin = "";
                      bytes.forEach((b) => {
                        bin += String.fromCharCode(b);
                      });
                      const b64 = btoa(bin);
                      void navigator.clipboard.writeText(b64);
                      setCopiedCookiesB64(true);
                      setTimeout(() => setCopiedCookiesB64(false), 2500);
                    } catch {
                      // ignore
                    }
                  }}
                  className="inline-flex items-center gap-1 rounded-lg border border-cyan-500/40 bg-cyan-500/15 px-2.5 py-1.5 text-xs font-medium text-cyan-200 hover:bg-cyan-500/25"
                >
                  {copiedCookiesB64 ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                  {copiedCookiesB64 ? "Đã copy Base64!" : "Copy YOUTUBE_COOKIES_BASE64 cho Render"}
                </button>
              )}

              {settings?.hasYoutubeCookies && (
                <button
                  type="button"
                  onClick={() => {
                    setClearYoutubeCookies((prev) => !prev);
                    setYoutubeCookies("");
                  }}
                  className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-xs ${
                    clearYoutubeCookies
                      ? "border-rose-500/60 bg-rose-500/15 text-rose-200"
                      : "border-zinc-700 text-zinc-400 hover:border-rose-500/50 hover:text-rose-300"
                  }`}
                >
                  <Trash2 className="h-3 w-3" />
                  {clearYoutubeCookies ? "Sẽ xóa khi bấm Lưu" : "Xóa cookies"}
                </button>
              )}
            </div>

            <textarea
              rows={3}
              value={youtubeCookies}
              onChange={(e) => {
                setYoutubeCookies(e.target.value);
                if (e.target.value.trim()) setClearYoutubeCookies(false);
              }}
              placeholder="Dán nội dung file cookies.txt (Netscape) hoặc chuỗi Base64 vào đây rồi bấm Lưu..."
              className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 font-mono text-[11px] text-zinc-200 placeholder:text-zinc-500 focus:border-amber-500 focus:outline-none"
            />
            <p className="text-[11px] leading-relaxed text-zinc-400">
              Cách lấy nhanh (30s): Cài extension{" "}
              <strong className="text-zinc-300">Get cookies.txt LOCALLY</strong> trên Chrome → mở tab ẩn danh đăng nhập 1 tài khoản YouTube phụ → vào <code className="rounded bg-zinc-800 px-1">youtube.com</code> bấm Export → chọn file ở trên rồi bấm <strong className="text-emerald-300">Lưu</strong> (chạy ngay) và bấm <strong className="text-cyan-300">Copy Base64</strong> dán vào biến <code className="rounded bg-zinc-800 px-1">YOUTUBE_COOKIES_BASE64</code> trên Render để giữ vĩnh viễn khi Render tự khởi động lại.
            </p>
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
