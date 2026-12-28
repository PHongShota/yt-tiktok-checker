import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

function killProcessTree(pid?: number): void {
  if (!pid) return;
  try {
    if (process.platform === "win32") {
      execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => {});
    } else {
      process.kill(pid, "SIGKILL");
    }
  } catch {
    // ignore
  }
}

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

  return new Promise<ExtractedTikTokContent>((resolve) => {
    let settled = false;
    let stdout = "";
    let stderr = "";
    const finish = (res: ExtractedTikTokContent) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res);
    };

    const child = spawn(pythonBin, [scriptPath, url], {
      windowsHide: true,
      env: {
        ...process.env,
        PYTHONIOENCODING: "utf-8",
      },
    });

    const timer = setTimeout(() => {
      killProcessTree(child.pid);
      finish({
        method: "failed",
        error: "Quá thời gian tải nội dung clip TikTok (25s) — tự bỏ qua để tránh treo.",
      });
    }, 25_000);

    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (stdout.length < 2 * 1024 * 1024) {
        stdout += chunk.toString();
      }
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (stderr.length < 256 * 1024) {
        stderr += chunk.toString();
      }
    });

    child.on("error", (err) => {
      finish({
        method: "failed",
        error: `Không thể chạy script TikTok: ${err.message.slice(0, 140)}`,
      });
    });

    child.on("close", () => {
      if (settled) return;
      try {
        const lines = stdout
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        const jsonLine = [...lines].reverse().find((l) => l.startsWith("{"));
        if (!jsonLine) {
          finish({
            method: "failed",
            error: stderr.trim()
              ? `Lỗi script TikTok: ${stderr.trim().slice(0, 140)}`
              : "Không nhận được phản hồi JSON từ script TikTok.",
          });
          return;
        }
        const parsed = JSON.parse(jsonLine) as ExtractedTikTokContent;
        finish(parsed);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        finish({
          method: "failed",
          error: `Lỗi đọc phản hồi TikTok: ${msg.slice(0, 140)}`,
        });
      }
    });
  });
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
