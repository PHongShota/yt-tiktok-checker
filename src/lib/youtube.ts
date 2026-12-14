import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { getRuntimeConfig } from "./env";
import type { YouTubeMetadata } from "./types";

const execFileAsync = promisify(execFile);

export function extractYouTubeVideoId(rawInput: string): string | null {
  const trimmed = rawInput.trim();
  if (!trimmed) return null;

  if (/^[A-Za-z0-9_-]{11}$/.test(trimmed)) {
    return trimmed;
  }

  const patterns = [
    /(?:v=|\/v\/|\/embed\/|\/shorts\/|\/live\/|youtu\.be\/)([A-Za-z0-9_-]{11})/,
  ];

  for (const pattern of patterns) {
    const match = trimmed.match(pattern);
    if (match?.[1]) {
      return match[1];
    }
  }

  return null;
}

export function parseBatchYouTubeInputs(rawText: string): {
  raw: string;
  videoId: string | null;
  canonicalUrl: string | null;
}[] {
  const lines = rawText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const seenIds = new Set<string>();
  const items: { raw: string; videoId: string | null; canonicalUrl: string | null }[] = [];

  for (const line of lines) {
    const videoId = extractYouTubeVideoId(line);
    if (videoId) {
      if (seenIds.has(videoId)) continue;
      seenIds.add(videoId);
      items.push({
        raw: line,
        videoId,
        canonicalUrl: `https://www.youtube.com/watch?v=${videoId}`,
      });
    } else {
      items.push({
        raw: line,
        videoId: null,
        canonicalUrl: null,
      });
    }
  }

  return items;
}

function resolvePythonExecutable(): string {
  if (process.env.PYTHON_BIN && fs.existsSync(process.env.PYTHON_BIN)) {
    return process.env.PYTHON_BIN;
  }

  const localAppData = process.env.LOCALAPPDATA;
  if (localAppData) {
    const candidates = [
      path.join(localAppData, "Programs", "Python", "Python313", "python.exe"),
      path.join(localAppData, "Programs", "Python", "Python312", "python.exe"),
      path.join(localAppData, "Programs", "Python", "Python311", "python.exe"),
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  }

  return process.platform === "win32" ? "python" : "python3";
}

export async function extractYouTubeData(videoIdOrUrl: string): Promise<YouTubeMetadata> {
  const videoId = extractYouTubeVideoId(videoIdOrUrl);
  if (!videoId) {
    throw new Error(`Link YouTube không hợp lệ: ${videoIdOrUrl}`);
  }

  const canonicalUrl = `https://www.youtube.com/watch?v=${videoId}`;
  const scriptPath = path.join(process.cwd(), "scripts", "extract_youtube.py");
  const pythonBin = resolvePythonExecutable();
  const runtimeCfg = getRuntimeConfig();

  try {
    const { stdout } = await execFileAsync(pythonBin, [scriptPath, canonicalUrl], {
      timeout: 60_000,
      maxBuffer: 4 * 1024 * 1024,
      env: {
        ...process.env,
        ...(runtimeCfg.youtubeApiKey ? { YOUTUBE_API_KEY: runtimeCfg.youtubeApiKey } : {}),
        PYTHONIOENCODING: "utf-8",
      },
    });

    const lines = stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const jsonLine = [...lines].reverse().find((l) => l.startsWith("{")) ?? stdout.trim();
    const parsed = JSON.parse(jsonLine) as YouTubeMetadata & { error?: string };
    if (parsed.error) {
      throw new Error(parsed.error);
    }
    return parsed;
  } catch (err: unknown) {
    if (err && typeof err === "object" && "stdout" in err) {
      const stdout = String((err as { stdout?: string }).stdout ?? "").trim();
      if (stdout.startsWith("{")) {
        try {
          const parsed = JSON.parse(stdout) as { error?: string };
          if (parsed.error) {
            throw new Error(parsed.error);
          }
        } catch (parseErr) {
          if (parseErr instanceof Error && parseErr.message !== stdout) {
            throw parseErr;
          }
        }
      }
    }
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Lỗi trích xuất YouTube (${videoId}): ${msg}`);
  }
}
