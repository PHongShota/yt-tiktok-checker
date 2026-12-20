"use client";

import { useState } from "react";
import { Check, Copy, ExternalLink, Layers, Users } from "lucide-react";
import type { KeywordLayers } from "@/lib/types";

interface KeywordLayersPanelProps {
  keywords: KeywordLayers;
}

const LAYER_META: {
  key: "layer1" | "layer2" | "layer3" | "layer4";
  badge: string;
  title: string;
  accent: string;
}[] = [
  {
    key: "layer1",
    badge: "Lớp 1",
    title: "Tiêu đề gốc + Tên kênh / Chính chủ",
    accent: "border-cyan-500/30 bg-cyan-500/10 text-cyan-300",
  },
  {
    key: "layer2",
    badge: "Lớp 2",
    title: "Biến tấu giật tít (kèm tên nhân vật)",
    accent: "border-violet-500/30 bg-violet-500/10 text-violet-300",
  },
  {
    key: "layer3",
    badge: "Lớp 3",
    title: "Tên nhân vật + Từ khóa lõi / Part 1-2",
    accent: "border-amber-500/30 bg-amber-500/10 text-amber-300",
  },
  {
    key: "layer4",
    badge: "Lớp 4",
    title: "Hook mở đầu (15 giây đầu)",
    accent: "border-emerald-500/30 bg-emerald-500/10 text-emerald-300",
  },
];

export function KeywordLayersPanel({ keywords }: KeywordLayersPanelProps) {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  async function handleCopy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(text);
      setTimeout(() => setCopiedKey((prev) => (prev === text ? null : prev)), 1500);
    } catch {
      // ignore clipboard errors
    }
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <h4 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-zinc-300">
          <Layers className="h-3.5 w-3.5 text-cyan-400" />
          Bộ từ khóa 4 lớp đã quét
        </h4>
        <span className="text-[11px] text-zinc-500">
          Bấm nút bên phải để mở tìm kiếm trực tiếp trên TikTok
        </span>
      </div>

      {Array.isArray(keywords.characters) && keywords.characters.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 rounded-xl border border-pink-500/25 bg-pink-500/5 px-3 py-2">
          <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-pink-300">
            <Users className="h-3.5 w-3.5" />
            Nhân vật / Thực thể chính:
          </span>
          {keywords.characters.map((ch, idx) => (
            <a
              key={`${ch}-${idx}`}
              href={`https://www.tiktok.com/search?q=${encodeURIComponent(ch)}`}
              target="_blank"
              rel="noopener noreferrer"
              title={`Tìm "${ch}" trên TikTok`}
              className="inline-flex items-center gap-1 rounded-full border border-pink-500/30 bg-zinc-900/90 px-2.5 py-0.5 text-[11px] font-medium text-pink-100 transition hover:border-pink-400 hover:bg-pink-500/20"
            >
              {ch}
              <ExternalLink className="h-2.5 w-2.5 opacity-70" />
            </a>
          ))}
        </div>
      )}

      <div className="grid grid-cols-1 gap-2.5 lg:grid-cols-2">
        {LAYER_META.map((meta) => {
          const list = keywords[meta.key] ?? [];
          return (
            <div
              key={meta.key}
              className="rounded-xl border border-zinc-800 bg-zinc-950/70 p-3"
            >
              <div className="mb-2 flex items-center gap-2">
                <span
                  className={`rounded-md border px-2 py-0.5 text-[10px] font-bold uppercase ${meta.accent}`}
                >
                  {meta.badge}
                </span>
                <span className="text-xs font-medium text-zinc-400">{meta.title}</span>
              </div>

              {list.length === 0 ? (
                <p className="text-xs italic text-zinc-600">Không có từ khóa ở lớp này</p>
              ) : (
                <div className="space-y-1.5">
                  {list.map((kw, idx) => {
                    const tiktokSearchUrl = `https://www.tiktok.com/search?q=${encodeURIComponent(kw)}`;
                    const isCopied = copiedKey === kw;
                    return (
                      <div
                        key={`${meta.key}-${idx}`}
                        className="flex items-center justify-between gap-2 rounded-lg border border-zinc-800/80 bg-zinc-900/70 px-2.5 py-1.5"
                      >
                        <span className="min-w-0 flex-1 break-words text-xs text-zinc-200">
                          {kw}
                        </span>

                        <div className="flex shrink-0 items-center gap-1">
                          <button
                            type="button"
                            onClick={() => handleCopy(kw)}
                            title="Copy từ khóa"
                            className="rounded-md p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
                          >
                            {isCopied ? (
                              <Check className="h-3.5 w-3.5 text-emerald-400" />
                            ) : (
                              <Copy className="h-3.5 w-3.5" />
                            )}
                          </button>

                          <a
                            href={tiktokSearchUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 rounded-md bg-zinc-800 px-2 py-1 text-[11px] font-medium text-zinc-100 transition hover:bg-pink-500/20 hover:text-pink-300"
                          >
                            Check nóng trên TikTok
                            <ExternalLink className="h-3 w-3" />
                          </a>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
