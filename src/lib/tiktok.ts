import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type ExtractedTikTokContent =
  | {
      method: "subtitle";
      transcript: string;
      caption: string;
      duration: number;
      thumbnailUrl?: string | null;
    }
  | {
      method: "audio_gemini";
      mediaPath: string;
      tempDir: string;
      mimeType: string;
      fileSize: number;
      caption: string;
      duration: number;
      thumbnailUrl?: string | null;
    }
  | {
      method: "failed";
      error: string;
      thumbnailUrl?: string | null;
    }
  | {
      method: "none";
      error: string;
    };

function resolvePythonExecutable(): string {
  if (process.env.PYTHON_BIN && fs.existsSync(process.env.PYTHON_BIN)) {
    return process.env.PYTHON_BIN;
  }

  const venvCandidates =
    process.platform === "win32"
      ? [
          path.join(process.cwd(), ".venv", "Scripts", "python.exe"),
          path.join(process.cwd(), "scripts", ".venv", "Scripts", "python.exe"),
        ]
      : [
          path.join(process.cwd(), ".venv", "bin", "python"),
          path.join(process.cwd(), "scripts", ".venv", "bin", "python"),
        ];
  for (const candidate of venvCandidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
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

export async function extractTikTokContent(url: string): Promise<ExtractedTikTokContent> {
  const scriptPath = path.join(process.cwd(), "scripts", "extract_tiktok.py");
  const pythonBin = resolvePythonExecutable();

  try {
    const { stdout } = await execFileAsync(pythonBin, [scriptPath, url], {
      timeout: 35_000,
      maxBuffer: 2 * 1024 * 1024,
      env: {
        ...process.env,
        PYTHONIOENCODING: "utf-8",
      },
    });

    const lines = stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const jsonLine = [...lines].reverse().find((l) => l.startsWith("{"));
    if (!jsonLine) {
      return {
        method: "failed",
        error: "Không nhận được phản hồi JSON từ script TikTok.",
      };
    }
    const parsed = JSON.parse(jsonLine) as ExtractedTikTokContent;
    return parsed;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      method: "failed",
      error: `Không thể trích xuất nội dung TikTok: ${msg.slice(0, 140)}`,
    };
  }
}

export function cleanupTikTokTempDir(tempDir?: string): void {
  if (!tempDir) return;
  try {
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  } catch {
    // ignore cleanup errors
  }
}
