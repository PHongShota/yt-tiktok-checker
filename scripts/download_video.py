#!/usr/bin/env python3
"""
Tải video / audio trực tiếp từ link (YouTube, TikTok, Facebook, Instagram...) bằng yt-dlp.
Xuất tiến trình dạng JSON-lines (stdout) để Next.js SSE stream real-time về trình duyệt.
Tự động nhận diện ffmpeg:
  - Có ffmpeg: tải chất lượng cao (1080p/best) và ghép hình+tiếng sang MP4 hoặc tách MP3.
  - Không có ffmpeg: tự động chọn luồng progressive đã ghép sẵn hình+tiếng để không bị lỗi.
"""

import json
import os
import re
import shutil
import sys
import time
from typing import Any, Dict, Optional

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8")

MAX_FILESIZE_BYTES = 500 * 1024 * 1024  # 500 MB


def emit(payload: Dict[str, Any]) -> None:
    print(json.dumps(payload, ensure_ascii=False), flush=True)


class _SilentLogger:
    def debug(self, msg: Any) -> None:
        pass

    def warning(self, msg: Any) -> None:
        pass

    def error(self, msg: Any) -> None:
        pass


def find_node_bin() -> Optional[str]:
    env_node = (os.environ.get("NODE_BIN") or "").strip()
    if env_node and os.path.isfile(env_node):
        return env_node
    which_node = shutil.which("node")
    if which_node:
        return which_node
    if os.name == "nt":
        for c in (r"C:\Program Files\nodejs\node.exe", r"C:\Program Files (x86)\nodejs\node.exe"):
            if os.path.isfile(c):
                return c
    return None


def find_ffmpeg_dir() -> Optional[str]:
    env_path = (os.environ.get("FFMPEG_PATH") or "").strip()
    if env_path:
        if os.path.isfile(env_path):
            return os.path.dirname(env_path)
        if os.path.isdir(env_path):
            return env_path

    which_bin = shutil.which("ffmpeg")
    if which_bin:
        return os.path.dirname(which_bin)

    if os.name == "nt":
        local_app = os.environ.get("LOCALAPPDATA") or ""
        candidates = [
            r"C:\ffmpeg\bin\ffmpeg.exe",
            r"C:\Program Files\ffmpeg\bin\ffmpeg.exe",
            os.path.join(local_app, "Microsoft", "WinGet", "Links", "ffmpeg.exe"),
        ]
        for c in candidates:
            if c and os.path.isfile(c):
                return os.path.dirname(c)

    return None


def sanitize_filename(name: str, fallback: str = "video") -> str:
    clean = re.sub(r'[<>:"/\\|?*\x00-\x1f]+', " ", name or "")
    clean = re.sub(r"\s+", " ", clean).strip(" .")
    if not clean:
        clean = fallback
    return clean[:110].strip(" .") or fallback


def format_bytes(num: float) -> str:
    if not num or num <= 0:
        return "0 B"
    for unit in ("B", "KB", "MB", "GB"):
        if num < 1024.0 or unit == "GB":
            return f"{num:.1f} {unit}" if unit != "B" else f"{int(num)} B"
        num /= 1024.0
    return f"{num:.1f} GB"


def detect_platform(url: str) -> str:
    low = url.lower()
    if "youtube.com" in low or "youtu.be" in low:
        return "youtube"
    if "tiktok.com" in low:
        return "tiktok"
    if "facebook.com" in low or "fb.watch" in low:
        return "facebook"
    if "instagram.com" in low:
        return "instagram"
    if "douyin.com" in low:
        return "douyin"
    return "video"


def select_format_string(quality: str, has_ffmpeg: bool, platform: str) -> str:
    if quality == "audio":
        return "bestaudio[ext=m4a]/bestaudio/best"

    if platform == "tiktok":
        return "b[ext=mp4]/best[ext=mp4]/best"

    if has_ffmpeg:
        if quality == "1080p":
            return "bv*[height<=1080][ext=mp4]+ba[ext=m4a]/b[height<=1080][ext=mp4]/bv*[height<=1080]+ba/b[height<=1080]/best"
        if quality == "720p":
            return "bv*[height<=720][ext=mp4]+ba[ext=m4a]/b[height<=720][ext=mp4]/bv*[height<=720]+ba/b[height<=720]/best"
        if quality == "480p":
            return "bv*[height<=480][ext=mp4]+ba[ext=m4a]/b[height<=480][ext=mp4]/bv*[height<=480]+ba/b[height<=480]/best"
        return "bv*[ext=mp4]+ba[ext=m4a]/b[ext=mp4]/bv*+ba/best"

    # Không có ffmpeg -> chỉ lấy định dạng đã ghép sẵn hình + tiếng để không lỗi merge
    if quality == "480p":
        return "b[height<=480][ext=mp4][acodec!=none][vcodec!=none]/b[height<=480][acodec!=none][vcodec!=none]/b[ext=mp4]/best"
    if quality == "720p":
        return "b[height<=720][ext=mp4][acodec!=none][vcodec!=none]/b[height<=720][acodec!=none][vcodec!=none]/b[ext=mp4]/best"
    return "b[ext=mp4][acodec!=none][vcodec!=none]/b[acodec!=none][vcodec!=none]/b[ext=mp4]/best"


def main() -> int:
    if len(sys.argv) < 3:
        emit({"type": "error", "error": "Thiếu tham số URL hoặc thư mục lưu tạm."})
        return 1

    url = sys.argv[1].strip()
    out_dir = sys.argv[2].strip()
    quality = (sys.argv[3].strip().lower() if len(sys.argv) >= 4 else "best")
    if quality not in ("best", "1080p", "720p", "480p", "audio"):
        quality = "best"

    if "tiktok.com" in url.lower() and "/photo/" in url.lower():
        emit({
            "type": "error",
            "error": "Bài đăng TikTok này là dạng ảnh (/photo/), không phải video để tải.",
        })
        return 1

    try:
        import yt_dlp
    except ImportError:
        emit({"type": "error", "error": "Máy chủ chưa cài yt-dlp."})
        return 1

    os.makedirs(out_dir, exist_ok=True)
    ffmpeg_dir = find_ffmpeg_dir()
    has_ffmpeg = bool(ffmpeg_dir)
    platform = detect_platform(url)
    fmt = select_format_string(quality, has_ffmpeg, platform)

    emit({
        "type": "status",
        "stage": "info",
        "message": "Đang lấy thông tin video và định dạng tải...",
    })

    last_emit_ts = 0.0

    def progress_hook(d: Dict[str, Any]) -> None:
        nonlocal last_emit_ts
        status = d.get("status")
        now = time.monotonic()
        if status == "downloading":
            if now - last_emit_ts < 0.35:
                return
            last_emit_ts = now
            downloaded = float(d.get("downloaded_bytes") or 0)
            total = float(d.get("total_bytes") or d.get("total_bytes_estimate") or 0)
            speed = float(d.get("speed") or 0)
            eta_raw = d.get("eta")
            eta = int(eta_raw) if isinstance(eta_raw, (int, float)) else None
            percent = min(99.0, (downloaded / total * 100.0)) if total > 0 else 0.0
            parts = [f"Đang tải {percent:.0f}%" if total > 0 else "Đang tải video..."]
            if total > 0:
                parts.append(f"({format_bytes(downloaded)} / {format_bytes(total)})")
            elif downloaded > 0:
                parts.append(f"({format_bytes(downloaded)})")
            if speed > 0:
                parts.append(f"• {format_bytes(speed)}/s")
            emit({
                "type": "progress",
                "percent": round(percent, 1),
                "downloadedBytes": int(downloaded),
                "totalBytes": int(total),
                "speedBytes": int(speed),
                "eta": eta,
                "message": " ".join(parts),
            })
        elif status == "finished":
            emit({
                "type": "status",
                "stage": "merging",
                "message": "Đang hoàn tất file video..." if not has_ffmpeg else "Đang ghép hình & âm thanh...",
            })

    out_tmpl = os.path.join(out_dir, "media.%(ext)s")
    node_bin = find_node_bin()
    ydl_opts: Dict[str, Any] = {
        "quiet": True,
        "no_warnings": True,
        "noprogress": True,
        "noplaylist": True,
        "format": fmt,
        "max_filesize": MAX_FILESIZE_BYTES,
        "outtmpl": out_tmpl,
        "socket_timeout": 20,
        "retries": 2,
        "fragment_retries": 2,
        "logger": _SilentLogger(),
        "progress_hooks": [progress_hook],
        "remote_components": ["ejs:github"],
        "http_headers": {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        },
    }
    if node_bin:
        ydl_opts["js_runtimes"] = {"node": {"path": node_bin}}
    else:
        ydl_opts["js_runtimes"] = {"node": {}}

    if ffmpeg_dir:
        ydl_opts["ffmpeg_location"] = ffmpeg_dir
        if quality == "audio":
            ydl_opts["postprocessors"] = [
                {
                    "key": "FFmpegExtractAudio",
                    "preferredcodec": "mp3",
                    "preferredquality": "192",
                }
            ]
        else:
            ydl_opts["merge_output_format"] = "mp4"

    try:
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(url, download=True)
            if not info:
                emit({"type": "error", "error": "Không lấy được dữ liệu video từ đường link này."})
                return 1

            # Tìm file đã tải thực tế trong thư mục tạm
            final_path = ""
            req_dls = info.get("requested_downloads") or []
            if req_dls and isinstance(req_dls[0], dict) and req_dls[0].get("filepath"):
                cand = str(req_dls[0]["filepath"])
                if os.path.isfile(cand):
                    final_path = cand

            if not final_path:
                prepared = ydl.prepare_filename(info)
                base, _ = os.path.splitext(prepared)
                for ext_try in (".mp4", ".mp3", ".m4a", ".webm", ".mkv", ".mov"):
                    if os.path.isfile(base + ext_try):
                        final_path = base + ext_try
                        break

            if not final_path:
                files = [
                    os.path.join(out_dir, f)
                    for f in os.listdir(out_dir)
                    if os.path.isfile(os.path.join(out_dir, f)) and not f.endswith(".part")
                ]
                if files:
                    files.sort(key=lambda p: os.path.getsize(p), reverse=True)
                    final_path = files[0]

            if not final_path or not os.path.isfile(final_path):
                emit({
                    "type": "error",
                    "error": "Không tìm thấy file sau khi tải (video có thể vượt quá 500MB hoặc bị giới hạn).",
                })
                return 1

            file_size = os.path.getsize(final_path)
            if file_size <= 0:
                emit({"type": "error", "error": "File tải về bị rỗng (0 byte)."})
                return 1

            ext = os.path.splitext(final_path)[1].lstrip(".").lower() or "mp4"
            title = str(info.get("title") or info.get("id") or "video").strip()
            vid_id = str(info.get("id") or "").strip()
            height = info.get("height")
            resolution = (
                "Audio"
                if quality == "audio"
                else (f"{int(height)}p" if isinstance(height, (int, float)) and height > 0 else ext.upper())
            )
            duration = int(info.get("duration") or 0)

            safe_title = sanitize_filename(title, fallback=vid_id or "video")
            suffix = f"_{vid_id}" if vid_id and vid_id not in safe_title else ""
            download_name = f"{safe_title}{suffix}.{ext}"

            emit({
                "type": "done",
                "filePath": final_path,
                "fileName": download_name,
                "fileSize": file_size,
                "title": title,
                "ext": ext,
                "resolution": resolution,
                "duration": duration,
                "hasFfmpeg": has_ffmpeg,
                "platform": platform,
            })
            return 0
    except Exception as exc:
        msg = str(exc).strip()
        # Rút gọn lỗi ANSI / verbose từ yt-dlp
        msg = re.sub(r"\x1b\[[0-9;]*m", "", msg)
        emit({"type": "error", "error": f"Không thể tải video: {msg[:240]}"})
        return 1


if __name__ == "__main__":
    sys.exit(main())
