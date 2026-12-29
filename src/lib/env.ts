import fs from "node:fs";
import path from "node:path";
import type { AppSettingsInput, AppSettingsPublic, SearchMode } from "./types";

const ENV_LOCAL_PATH = path.join(process.cwd(), ".env.local");
const COOKIES_FILE_PATH = path.join(process.cwd(), "data", "cookies.txt");

function getYoutubeCookiesStatus(): { has: boolean; source: "file" | "env" | "none" } {
  try {
    if (fs.existsSync(COOKIES_FILE_PATH) && fs.statSync(COOKIES_FILE_PATH).size > 20) {
      return { has: true, source: "file" };
    }
    const rootCookies = path.join(process.cwd(), "cookies.txt");
    if (fs.existsSync(rootCookies) && fs.statSync(rootCookies).size > 20) {
      return { has: true, source: "file" };
    }
  } catch {
    // ignore
  }
  const fileEnv = readEnvLocalMap();
  const envVal = (
    fileEnv.YOUTUBE_COOKIES_BASE64 ??
    process.env.YOUTUBE_COOKIES_BASE64 ??
    fileEnv.YOUTUBE_COOKIES ??
    process.env.YOUTUBE_COOKIES ??
    ""
  ).trim();
  if (envVal.length > 20) {
    return { has: true, source: "env" };
  }
  return { has: false, source: "none" };
}

const APIFY_SLOT_KEYS = [
  "APIFY_API_TOKEN",
  "APIFY_API_TOKEN_2",
  "APIFY_API_TOKEN_3",
  "APIFY_API_TOKEN_4",
  "APIFY_API_TOKEN_5",
  "APIFY_API_TOKEN_6",
  "APIFY_API_TOKEN_7",
  "APIFY_API_TOKEN_8",
] as const;

const MANAGED_KEYS = [
  "GEMINI_API_KEY",
  ...APIFY_SLOT_KEYS,
  "SERPER_API_KEY",
  "YOUTUBE_API_KEY",
  "SEARCH_MODE",
  "EARLY_EXIT",
  "USE_CACHE",
] as const;

const VALID_SEARCH_MODES: SearchMode[] = [
  "apify",
  "apify_serper",
  "serper",
  "gemini_grounding",
];

function parseEnvFile(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let value = line.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

function readEnvLocalMap(): Record<string, string> {
  try {
    if (!fs.existsSync(ENV_LOCAL_PATH)) return {};
    const content = fs.readFileSync(ENV_LOCAL_PATH, "utf-8");
    return parseEnvFile(content);
  } catch {
    return {};
  }
}

function readApifySlotValues(fileEnv: Record<string, string>): string[] {
  return APIFY_SLOT_KEYS.map((key) => (fileEnv[key] ?? process.env[key] ?? "").trim());
}

export function getRuntimeConfig(): {
  geminiApiKey: string;
  apifyApiToken: string;
  apifyApiTokens: string[];
  serperApiKey: string;
  youtubeApiKey: string;
  searchMode: SearchMode;
  earlyExit: boolean;
  useCache: boolean;
} {
  const fileEnv = readEnvLocalMap();

  const geminiApiKey = (fileEnv.GEMINI_API_KEY ?? process.env.GEMINI_API_KEY ?? "").trim();

  // Gom toàn bộ 8 slot APIFY_API_TOKEN..APIFY_API_TOKEN_8 (cộng thêm APIFY_API_TOKENS nếu user đặt dạng danh sách)
  const slotValues = readApifySlotValues(fileEnv);
  const extraListRaw = (fileEnv.APIFY_API_TOKENS ?? process.env.APIFY_API_TOKENS ?? "").trim();
  const extraTokens = extraListRaw
    ? extraListRaw
        .split(/[\r\n,]+/)
        .map((t) => t.trim())
        .filter(Boolean)
    : [];

  const seenTokens = new Set<string>();
  const apifyApiTokens: string[] = [];
  for (const t of [...slotValues, ...extraTokens]) {
    if (!t || seenTokens.has(t)) continue;
    seenTokens.add(t);
    apifyApiTokens.push(t);
  }
  const apifyApiToken = apifyApiTokens[0] ?? "";

  const serperApiKey = (fileEnv.SERPER_API_KEY ?? process.env.SERPER_API_KEY ?? "").trim();
  const youtubeApiKey = (fileEnv.YOUTUBE_API_KEY ?? process.env.YOUTUBE_API_KEY ?? "").trim();

  const rawSearchMode = (fileEnv.SEARCH_MODE ?? process.env.SEARCH_MODE ?? "apify").trim();
  const searchMode: SearchMode = VALID_SEARCH_MODES.includes(rawSearchMode as SearchMode)
    ? (rawSearchMode as SearchMode)
    : "serper";

  const rawEarlyExit = (fileEnv.EARLY_EXIT ?? process.env.EARLY_EXIT ?? "false").trim().toLowerCase();
  const earlyExit = rawEarlyExit === "true";

  const rawUseCache = (fileEnv.USE_CACHE ?? process.env.USE_CACHE ?? "true").trim().toLowerCase();
  const useCache = rawUseCache !== "false";

  return {
    geminiApiKey,
    apifyApiToken,
    apifyApiTokens,
    serperApiKey,
    youtubeApiKey,
    searchMode,
    earlyExit,
    useCache,
  };
}

export function maskSecret(secret: string): string {
  if (!secret) return "";
  if (secret.length <= 8) return "••••••••";
  return `${secret.slice(0, 4)}••••${secret.slice(-4)}`;
}

export function getPublicSettings(): AppSettingsPublic {
  const fileEnv = readEnvLocalMap();
  const cfg = getRuntimeConfig();
  const slotValues = readApifySlotValues(fileEnv);
  const apifyTokenSlots = slotValues.map((val, idx) => ({
    slot: idx + 1,
    hasToken: Boolean(val),
    masked: maskSecret(val),
  }));

  return {
    hasGeminiKey: Boolean(cfg.geminiApiKey),
    geminiKeyMasked: maskSecret(cfg.geminiApiKey),
    hasSerperKey: Boolean(cfg.serperApiKey),
    serperKeyMasked: maskSecret(cfg.serperApiKey),
    hasApifyToken: cfg.apifyApiTokens.length > 0,
    apifyTokenMasked: maskSecret(cfg.apifyApiToken),
    apifyTokenCount: cfg.apifyApiTokens.length,
    apifyTokenSlots,
    hasYoutubeApiKey: Boolean(cfg.youtubeApiKey),
    youtubeApiKeyMasked: maskSecret(cfg.youtubeApiKey),
    hasYoutubeCookies: getYoutubeCookiesStatus().has,
    youtubeCookiesSource: getYoutubeCookiesStatus().source,
    searchMode: cfg.searchMode,
    earlyExit: cfg.earlyExit,
    useCache: cfg.useCache,
  };
}

function formatEnvValue(val: string): string {
  if (/[\s#"']/.test(val)) {
    return `"${val.replace(/"/g, '\\"')}"`;
  }
  return val;
}

export function saveSettingsToEnvLocal(input: AppSettingsInput): AppSettingsPublic {
  const existing = readEnvLocalMap();
  const next: Record<string, string> = { ...existing };

  if (typeof input.geminiApiKey === "string" && input.geminiApiKey.trim().length > 0) {
    const trimmedGem = input.geminiApiKey.trim();
    if (/^apify_/i.test(trimmedGem)) {
      throw new Error("Bạn đang dán nhầm Apify Token (apify_...) vào ô Gemini API Key! Hãy dán đúng Gemini API Key.");
    }
    next.GEMINI_API_KEY = trimmedGem;
  }

  if (input.clearApifyToken) {
    next.APIFY_API_TOKEN = "";
  } else if (typeof input.apifyApiToken === "string" && input.apifyApiToken.trim().length > 0) {
    next.APIFY_API_TOKEN = input.apifyApiToken.trim();
  }

  if (Array.isArray(input.apifyTokenSlots)) {
    for (const item of input.apifyTokenSlots) {
      const idx = item.slot - 1;
      if (idx < 0 || idx >= APIFY_SLOT_KEYS.length) continue;
      const envKey = APIFY_SLOT_KEYS[idx];
      if (item.clear) {
        next[envKey] = "";
      } else if (typeof item.token === "string" && item.token.trim().length > 0) {
        next[envKey] = item.token.trim();
      }
    }
  }

  if (input.clearSerperKey) {
    next.SERPER_API_KEY = "";
  } else if (typeof input.serperApiKey === "string" && input.serperApiKey.trim().length > 0) {
    next.SERPER_API_KEY = input.serperApiKey.trim();
  }

  if (input.clearYoutubeApiKey) {
    next.YOUTUBE_API_KEY = "";
  } else if (typeof input.youtubeApiKey === "string" && input.youtubeApiKey.trim().length > 0) {
    next.YOUTUBE_API_KEY = input.youtubeApiKey.trim();
  }

  if (input.clearYoutubeCookies) {
    try {
      if (fs.existsSync(COOKIES_FILE_PATH)) fs.unlinkSync(COOKIES_FILE_PATH);
    } catch {
      // ignore
    }
    next.YOUTUBE_COOKIES_BASE64 = "";
    delete process.env.YOUTUBE_COOKIES_FILE;
    process.env.YOUTUBE_COOKIES_BASE64 = "";
  } else if (typeof input.youtubeCookies === "string" && input.youtubeCookies.trim().length > 0) {
    let rawCookie = input.youtubeCookies.trim();
    // Hỗ trợ dán cả Base64 lẫn text Netscape cookies.txt thuần
    if (!rawCookie.includes("\t") && !rawCookie.includes("\n") && /^[A-Za-z0-9+/=\s]+$/.test(rawCookie)) {
      try {
        const decoded = Buffer.from(rawCookie.replace(/\s+/g, ""), "base64").toString("utf-8");
        if (decoded.includes("\t") || decoded.includes("youtube.com")) {
          rawCookie = decoded;
        }
      } catch {
        // keep raw
      }
    }
    fs.mkdirSync(path.dirname(COOKIES_FILE_PATH), { recursive: true });
    fs.writeFileSync(COOKIES_FILE_PATH, rawCookie + "\n", "utf-8");
    process.env.YOUTUBE_COOKIES_FILE = COOKIES_FILE_PATH;
    const b64 = Buffer.from(rawCookie, "utf-8").toString("base64");
    next.YOUTUBE_COOKIES_BASE64 = b64;
    process.env.YOUTUBE_COOKIES_BASE64 = b64;
  }

  if (input.searchMode && VALID_SEARCH_MODES.includes(input.searchMode)) {
    next.SEARCH_MODE = input.searchMode;
  }

  if (typeof input.earlyExit === "boolean") {
    next.EARLY_EXIT = input.earlyExit ? "true" : "false";
  }

  if (typeof input.useCache === "boolean") {
    next.USE_CACHE = input.useCache ? "true" : "false";
  }

  const lines: string[] = [
    "# Auto-managed by YT-TikTok Reup Checker Settings UI",
  ];

  for (const key of MANAGED_KEYS) {
    if (key in next) {
      lines.push(`${key}=${formatEnvValue(next[key])}`);
    }
  }

  for (const [key, val] of Object.entries(next)) {
    if (!(MANAGED_KEYS as readonly string[]).includes(key)) {
      lines.push(`${key}=${formatEnvValue(val)}`);
    }
  }

  const tmpPath = `${ENV_LOCAL_PATH}.tmp`;
  fs.writeFileSync(tmpPath, lines.join("\n") + "\n", "utf-8");
  fs.renameSync(tmpPath, ENV_LOCAL_PATH);

  for (const key of MANAGED_KEYS) {
    if (key in next) {
      process.env[key] = next[key];
    }
  }

  return getPublicSettings();
}
