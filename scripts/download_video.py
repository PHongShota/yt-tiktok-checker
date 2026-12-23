#!/usr/bin/env python3
"""
Tải video / audio trực tiếp từ link (YouTube, TikTok, Facebook, Instagram...) bằng yt-dlp.
Xuất tiến trình dạng JSON-lines (stdout) để Next.js SSE stream real-time về trình duyệt.
Tính năng chống lỗi:
  - Tự động nhận diện ffmpeg (cục bộ / hệ thống) để ghép MP4 chất lượng cao hoặc tách MP3.
  - Tự động thử nhiều YouTube player_client (android_vr, tv_embedded, ios, mweb, web) + hỗ trợ YOUTUBE_COOKIES.
  - Không bị lỗi văng file >500MB ở chế độ "best": ưu tiên <=1080p H.264/MP4 và tự hạ chất lượng nếu quá nặng.
  - Fallback tự động sang TikWM HD API (không logo) nếu TikTok chặn IP máy chủ cloud (Render).
"""

import base64
import json
import os
import re
import shutil
import sys
import tempfile
import time
import urllib.parse
import urllib.request
from typing import Any, Dict, List, Optional, Tuple

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8")

IS_RENDER = bool(os.environ.get("RENDER") or os.environ.get("RENDER_EXTERNAL_URL"))
MAX_FILESIZE_BYTES = (420 if IS_RENDER else 800) * 1024 * 1024  # 420MB trên Render, 800MB local
USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36"
)


def emit(payload: Dict[str, Any]) -> None:
    print(json.dumps(payload, ensure_ascii=False), flush=True)


class _CaptureLogger:
    def __init__(self) -> None:
        self.cookies_invalid = False
        self.warnings: List[str] = []

    def debug(self, msg: Any) -> None:
        pass

    def warning(self, msg: Any) -> None:
        text = str(msg or "")
        if "cookies are no longer valid" in text.lower() or "rotated in the browser" in text.lower():
            self.cookies_invalid = True
        if len(self.warnings) < 20:
            self.warnings.append(text[:240])

    def error(self, msg: Any) -> None:
        pass


def has_local_ejs() -> bool:
    try:
        import yt_dlp_ejs  # noqa: F401
        return True
    except Exception:
        return False


def find_aria2c_bin() -> Optional[str]:
    env_bin = (os.environ.get("ARIA2C_BIN") or "").strip()
    if env_bin and os.path.isfile(env_bin):
        return env_bin
    which_bin = shutil.which("aria2c")
    if which_bin:
        return which_bin
    if os.name == "nt":
        script_dir = os.path.dirname(os.path.abspath(__file__))
        repo_root = os.path.abspath(os.path.join(script_dir, ".."))
        for c in (
            os.path.join(repo_root, "bin", "aria2c.exe"),
            r"C:\aria2\aria2c.exe",
            r"C:\Program Files\aria2\aria2c.exe",
        ):
            if os.path.isfile(c):
                return c
    return None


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

    script_dir = os.path.dirname(os.path.abspath(__file__))
    repo_root = os.path.abspath(os.path.join(script_dir, ".."))

    if os.name == "nt":
        local_app = os.environ.get("LOCALAPPDATA") or ""
        user_profile = os.environ.get("USERPROFILE") or ""
        candidates = [
            os.path.join(repo_root, "bin", "ffmpeg.exe"),
            r"C:\ffmpeg\bin\ffmpeg.exe",
            r"C:\Program Files\ffmpeg\bin\ffmpeg.exe",
            os.path.join(local_app, "Microsoft", "WinGet", "Links", "ffmpeg.exe"),
            os.path.join(user_profile, "Documents", "TikTok_Tool_Pro", "ffmpeg.exe"),
            os.path.join(user_profile, "Documents", "Download Video Youtube", "ffmpeg.exe"),
            os.path.join(repo_root, "..", "PhongCut", "bin", "ffmpeg.exe"),
        ]
        for c in candidates:
            if c and os.path.isfile(c):
                return os.path.dirname(os.path.abspath(c))
    else:
        for c in (os.path.join(repo_root, "bin", "ffmpeg"), "/usr/bin/ffmpeg", "/usr/local/bin/ffmpeg"):
            if os.path.isfile(c):
                return os.path.dirname(c)

    return None


def resolve_cookies_file(out_dir: str) -> Optional[str]:
    """Hỗ trợ YOUTUBE_COOKIES_FILE, YOUTUBE_COOKIES (Netscape text), YOUTUBE_COOKIES_BASE64 hoặc cookies.txt."""
    env_file = (os.environ.get("YOUTUBE_COOKIES_FILE") or "").strip()
    if env_file and os.path.isfile(env_file):
        return env_file

    script_dir = os.path.dirname(os.path.abspath(__file__))
    repo_root = os.path.abspath(os.path.join(script_dir, ".."))
    for local_cand in (
        os.path.join(repo_root, "data", "cookies.txt"),
        os.path.join(repo_root, "cookies.txt"),
    ):
        if os.path.isfile(local_cand) and os.path.getsize(local_cand) > 20:
            return local_cand

    raw_b64 = (os.environ.get("YOUTUBE_COOKIES_BASE64") or "").strip()
    raw_txt = (os.environ.get("YOUTUBE_COOKIES") or "").strip()
    content = ""
    if raw_b64:
        try:
            clean_b64 = re.sub(r"\s+", "", raw_b64)
            content = base64.b64decode(clean_b64).decode("utf-8", errors="ignore")
        except Exception:
            content = ""
    elif raw_txt:
        content = raw_txt.replace("\\n", "\n").replace("\\t", "\t")
        # Tự động vá trường hợp dán trực tiếp vào ô 1 dòng bị mất \n trước .youtube.com
        if "\n" not in content and ".youtube.com" in content:
            content = "# Netscape HTTP Cookie File\n" + re.sub(r"\s+(?=\.?youtube\.com\b)", "\n", content)
            repaired_lines = []
            for ln in content.splitlines():
                if ln.startswith("#") or not ln.strip():
                    repaired_lines.append(ln)
                elif "\t" not in ln:
                    parts = ln.strip().split(None, 6)
                    if len(parts) == 7:
                        repaired_lines.append("\t".join(parts))
                else:
                    repaired_lines.append(ln)
            content = "\n".join(repaired_lines)

    if content and ("youtube.com" in content or "\t" in content):
        cookie_path = os.path.join(out_dir, ".cookies.txt")
        with open(cookie_path, "w", encoding="utf-8") as fh:
            fh.write(content.rstrip() + "\n")
        return cookie_path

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
        return "b[ext=mp4]/best[ext=mp4]/bv*+ba/best"

    max_mb = max(100, int(MAX_FILESIZE_BYTES // (1024 * 1024)) - 20)
    fs = f"[filesize_approx<{max_mb}M]"

    if has_ffmpeg:
        if quality == "480p":
            return (
                "bv*[height<=480][vcodec^=avc1]+ba[ext=m4a]/"
                "bv*[height<=480][ext=mp4]+ba[ext=m4a]/"
                "b[height<=480][ext=mp4]/bv*[height<=480]+ba/b[height<=480]/best"
            )
        if quality == "720p":
            return (
                f"bv*[height<=720][vcodec^=avc1]{fs}+ba[ext=m4a]/"
                "bv*[height<=720][vcodec^=avc1]+ba[ext=m4a]/"
                "bv*[height<=720][ext=mp4]+ba[ext=m4a]/"
                "b[height<=720][ext=mp4]/bv*[height<=720]+ba/b[height<=720]/best"
            )
        # Cả "best" và "1080p": ưu tiên <=1080p H.264/MP4 dưới giới hạn dung lượng để tránh tải 4K >500MB bị văng
        return (
            f"bv*[height<=1080][vcodec^=avc1]{fs}+ba[ext=m4a]/"
            f"bv*[height<=1080][ext=mp4]{fs}+ba[ext=m4a]/"
            f"bv*[height<=720][ext=mp4]{fs}+ba[ext=m4a]/"
            "bv*[height<=1080][ext=mp4]+ba[ext=m4a]/"
            "b[height<=1080][ext=mp4]/bv*[height<=1080]+ba/b[height<=1080]/best"
        )

    # Không có ffmpeg -> chỉ lấy định dạng đã ghép sẵn hình + tiếng
    if quality == "480p":
        return "b[height<=480][ext=mp4][acodec!=none][vcodec!=none]/b[height<=480][acodec!=none][vcodec!=none]/b[ext=mp4]/best"
    if quality == "720p":
        return "b[height<=720][ext=mp4][acodec!=none][vcodec!=none]/b[height<=720][acodec!=none][vcodec!=none]/b[ext=mp4]/best"
    return "b[ext=mp4][acodec!=none][vcodec!=none]/b[acodec!=none][vcodec!=none]/b[ext=mp4]/best"


def clean_temp_media(out_dir: str) -> None:
    try:
        for f in os.listdir(out_dir):
            if f.startswith("media."):
                p = os.path.join(out_dir, f)
                if os.path.isfile(p):
                    os.remove(p)
    except Exception:
        pass


def find_downloaded_file(out_dir: str, info: Dict[str, Any], ydl: Any) -> str:
    req_dls = info.get("requested_downloads") or []
    if req_dls and isinstance(req_dls[0], dict) and req_dls[0].get("filepath"):
        cand = str(req_dls[0]["filepath"])
        if os.path.isfile(cand) and os.path.getsize(cand) > 0:
            return cand

    try:
        prepared = ydl.prepare_filename(info)
        base, _ = os.path.splitext(prepared)
        for ext_try in (".mp4", ".mp3", ".m4a", ".webm", ".mkv", ".mov"):
            cand = base + ext_try
            if os.path.isfile(cand) and os.path.getsize(cand) > 0:
                return cand
    except Exception:
        pass

    files = [
        os.path.join(out_dir, f)
        for f in os.listdir(out_dir)
        if f.startswith("media.")
        and os.path.isfile(os.path.join(out_dir, f))
        and not f.endswith((".part", ".ytdl", ".temp"))
        and os.path.getsize(os.path.join(out_dir, f)) > 0
    ]
    if files:
        files.sort(key=lambda p: os.path.getsize(p), reverse=True)
        return files[0]
    return ""


def download_stream_to_file(
    media_url: str,
    dest_path: str,
    referer: Optional[str] = None,
) -> int:
    headers = {"User-Agent": USER_AGENT}
    if referer:
        headers["Referer"] = referer
    req = urllib.request.Request(media_url, headers=headers)
    downloaded = 0
    last_emit = 0.0
    t0 = time.monotonic()

    with urllib.request.urlopen(req, timeout=30) as resp, open(dest_path, "wb") as out:
        total = int(resp.headers.get("Content-Length") or 0)
        if total > MAX_FILESIZE_BYTES:
            raise ValueError(f"Video vượt quá giới hạn dung lượng ({format_bytes(MAX_FILESIZE_BYTES)}).")
        while True:
            chunk = resp.read(256 * 1024)
            if not chunk:
                break
            out.write(chunk)
            downloaded += len(chunk)
            if downloaded > MAX_FILESIZE_BYTES:
                raise ValueError(f"Video vượt quá giới hạn dung lượng ({format_bytes(MAX_FILESIZE_BYTES)}).")
            now = time.monotonic()
            if now - last_emit >= 0.35:
                last_emit = now
                elapsed = max(0.1, now - t0)
                speed = downloaded / elapsed
                pct = min(99.0, downloaded / total * 100.0) if total > 0 else 0.0
                parts = [f"Đang tải {pct:.0f}%" if total > 0 else "Đang tải video..."]
                if total > 0:
                    parts.append(f"({format_bytes(downloaded)} / {format_bytes(total)})")
                else:
                    parts.append(f"({format_bytes(downloaded)})")
                if speed > 0:
                    parts.append(f"• {format_bytes(speed)}/s")
                emit({
                    "type": "progress",
                    "percent": round(pct, 1),
                    "downloadedBytes": int(downloaded),
                    "totalBytes": int(total),
                    "speedBytes": int(speed),
                    "eta": int((total - downloaded) / speed) if total > downloaded and speed > 0 else None,
                    "message": " ".join(parts),
                })
    return downloaded


def try_tiktok_tikwm_fallback(url: str, out_dir: str, quality: str, has_ffmpeg: bool) -> Optional[Dict[str, Any]]:
    """Fallback siêu ổn định cho TikTok khi IP máy chủ cloud bị TikTok chặn yt-dlp."""
    try:
        emit({
            "type": "status",
            "stage": "info",
            "message": "Đang thử nguồn dự phòng TikTok HD (không logo)...",
        })
        api_url = "https://www.tikwm.com/api/?hd=1&url=" + urllib.parse.quote(url, safe="")
        req = urllib.request.Request(
            api_url,
            headers={"User-Agent": USER_AGENT, "Accept": "application/json"},
        )
        with urllib.request.urlopen(req, timeout=15) as resp:
            payload = json.loads(resp.read().decode("utf-8", errors="ignore"))
        if payload.get("code") != 0 or not isinstance(payload.get("data"), dict):
            return None
        data = payload["data"]
        if quality == "audio":
            media_url = data.get("music") or data.get("play")
            ext = "mp3" if data.get("music") else "mp4"
        else:
            media_url = data.get("hdplay") or data.get("play") or data.get("wmplay")
            ext = "mp4"
        if not media_url:
            return None
        if media_url.startswith("/"):
            media_url = "https://www.tikwm.com" + media_url

        dest = os.path.join(out_dir, f"media.{ext}")
        size = download_stream_to_file(media_url, dest, referer="https://www.tikwm.com/")
        if size <= 0 or not os.path.isfile(dest):
            return None

        title = str(data.get("title") or data.get("id") or "tiktok_video").strip()
        vid_id = str(data.get("id") or "").strip()
        duration = int(data.get("duration") or 0)
        safe_title = sanitize_filename(title, fallback=vid_id or "tiktok")
        suffix = f"_{vid_id}" if vid_id and vid_id not in safe_title else ""
        return {
            "type": "done",
            "filePath": dest,
            "fileName": f"{safe_title}{suffix}.{ext}",
            "fileSize": size,
            "title": title,
            "ext": ext,
            "resolution": "Audio" if quality == "audio" else ("HD" if data.get("hdplay") else "MP4"),
            "duration": duration,
            "hasFfmpeg": has_ffmpeg,
            "platform": "tiktok",
        }
    except Exception:
        return None


def build_ytdlp_strategies(platform: str, cookie_file: Optional[str]) -> List[Tuple[str, Dict[str, Any]]]:
    if platform == "youtube":
        strategies: List[Tuple[str, Dict[str, Any]]] = []
        if cookie_file:
            # Ưu tiên giữ cookiefile xuyên suốt các client ổn định trên yt-dlp 2026
            strategies.append(("YouTube (Cookies)", {"cookiefile": cookie_file}))
            strategies.append((
                "YouTube TV + Cookies",
                {"cookiefile": cookie_file, "extractor_args": {"youtube": {"player_client": ["tv_downgraded", "web"]}}},
            ))
            strategies.append((
                "YouTube Embedded + Cookies",
                {"cookiefile": cookie_file, "extractor_args": {"youtube": {"player_client": ["web_embedded"]}}},
            ))
        # Dự phòng không cookie (khi chạy local hoặc khi cookie đã bị xoay vòng)
        strategies.append(("YouTube chuẩn", {}))
        strategies.append((
            "YouTube HLS (chống 403)",
            {"_prefer_hls": True},
        ))
        strategies.append((
            "YouTube TV / Web",
            {"extractor_args": {"youtube": {"player_client": ["tv_downgraded", "web"]}}},
        ))
        strategies.append((
            "YouTube Android VR",
            {"extractor_args": {"youtube": {"player_client": ["android_vr"]}}},
        ))
        strategies.append((
            "YouTube Embedded",
            {"extractor_args": {"youtube": {"player_client": ["web_embedded"]}}},
        ))
        return strategies

    if platform == "tiktok":
        return [
            ("TikTok chuẩn", {}),
            ("TikTok Mobile", {"extractor_args": {"tiktok": {"api_hostname": "api22-normal-c-useast2a.tiktokv.com"}}}),
        ]

    return [("Mặc định", {})]


def pick_most_relevant_error(errors: List[str], fallback: str) -> str:
    for err in errors:
        low = err.lower()
        if (
            "sign in to confirm" in low
            or "confirm you're not a bot" in low
            or "confirm you’re not a bot" in low
            or "cookies are no longer valid" in low
            or "private video" in low
            or "video unavailable" in low
            or "members-only" in low
            or "age-restricted" in low
        ):
            return err
    return errors[0] if errors else fallback


def format_friendly_error(
    raw_msg: str,
    platform: str,
    has_cookies: bool,
    cookies_invalid: bool = False,
) -> str:
    msg = re.sub(r"\x1b\[[0-9;]*m", "", raw_msg or "").strip()
    low = msg.lower()
    if platform == "youtube" and cookies_invalid:
        return (
            "Cookie YouTube đã bị hết hạn / trình duyệt tự xoay vòng (rotated)! "
            "Mẹo xuất cookie sống lâu: Mở Cửa sổ Ẩn danh (Ctrl+Shift+N) → đăng nhập YouTube phụ → "
            "vào youtube.com/robots.txt → Export cookies.txt → ĐÓNG NGAY cửa sổ ẩn danh đó rồi nạp lại vào Cài đặt / Render."
        )
    if platform == "youtube" and (
        "sign in to confirm you're not a bot" in low
        or "sign in to confirm" in low
        or "confirm you’re not a bot" in low
    ):
        if has_cookies:
            return (
                "YouTube từ chối cookie hiện tại trên IP Render (cookie có thể đã hết hạn hoặc bị xoay vòng). "
                "Hãy xuất lại cookies.txt từ Cửa sổ Ẩn danh (vào youtube.com/robots.txt rồi đóng ngay cửa sổ ẩn danh) "
                "và cập nhật lại trong Cài đặt / YOUTUBE_COOKIES_BASE64."
            )
        if IS_RENDER:
            return (
                "YouTube đang chặn IP máy chủ cloud (Render) yêu cầu xác minh không phải bot. "
                "Hãy thêm biến môi trường YOUTUBE_COOKIES_BASE64 trên Render (hoặc nạp cookies.txt trong Cài đặt), "
                "hoặc chạy app trên máy tính (local) để tải bình thường!"
            )
        return (
            "YouTube yêu cầu xác minh đăng nhập (chống bot) với video/IP này. "
            "Hãy thêm file cookies.txt hoặc biến YOUTUBE_COOKIES để tải được video này."
        )
    if platform == "youtube" and "failed to extract any player response" in low:
        if IS_RENDER:
            return (
                "YouTube đang chặn phản hồi tải video từ IP máy chủ Render (hoặc cookie YouTube đã hết hạn). "
                "Hãy xuất lại cookies.txt mới từ Cửa sổ Ẩn danh (vào youtube.com/robots.txt rồi đóng ngay) "
                "và cập nhật vào Cài đặt / YOUTUBE_COOKIES_BASE64, hoặc chạy tool trên máy tính (local)."
            )
        return (
            "YouTube không trả về player response cho video này (có thể do giới hạn IP/cookie). "
            "Hãy thử thêm cookies.txt mới trong Cài đặt hoặc thử lại sau vài giây."
        )
    if "private video" in low or "this video is private" in low:
        return "Video này đang để chế độ Riêng tư (Private), không thể tải."
    if "video unavailable" in low or "not available" in low:
        return "Video không khả dụng, đã bị xóa hoặc bị giới hạn quốc gia."
    if "file is larger than max-filesize" in low or "max_filesize" in low:
        return "Video vượt quá giới hạn dung lượng. Hãy chọn chất lượng 720p hoặc 480p rồi thử lại."
    if "requested format is not available" in low:
        return "Định dạng chất lượng bạn chọn không có sẵn cho video này. Hãy thử chọn 'Tốt nhất (MP4)' hoặc 720p."
    return f"Không thể tải video: {msg[:240]}"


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
        emit({"type": "error", "error": "Máy chủ chưa cài yt-dlp. Hãy cài gói trong scripts/requirements.txt."})
        return 1

    os.makedirs(out_dir, exist_ok=True)
    ffmpeg_dir = find_ffmpeg_dir()
    has_ffmpeg = bool(ffmpeg_dir)
    platform = detect_platform(url)
    fmt = select_format_string(quality, has_ffmpeg, platform)
    cookie_file = resolve_cookies_file(out_dir)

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
    aria2c_bin = find_aria2c_bin()
    capture_logger = _CaptureLogger()
    base_opts: Dict[str, Any] = {
        "quiet": True,
        "no_warnings": False,
        "noprogress": True,
        "noplaylist": True,
        "format": fmt,
        "max_filesize": MAX_FILESIZE_BYTES,
        "outtmpl": out_tmpl,
        "socket_timeout": 20,
        "retries": 2,
        "fragment_retries": 2,
        "concurrent_fragment_downloads": 8,
        "http_chunk_size": 10 * 1024 * 1024,  # 10MB/chunk giúp tránh YouTube bóp băng thông 1 luồng
        "buffersize": 1024 * 1024,
        "logger": capture_logger,
        "progress_hooks": [progress_hook],
        "http_headers": {
            "User-Agent": USER_AGENT,
        },
    }
    if not has_local_ejs():
        base_opts["remote_components"] = ["ejs:github"]
    if aria2c_bin:
        base_opts["external_downloader"] = aria2c_bin
        base_opts["external_downloader_args"] = {
            "aria2c": [
                "-x", "8",
                "-s", "8",
                "-k", "1M",
                "--min-split-size=1M",
                "--file-allocation=none",
                "--summary-interval=0",
                "--console-log-level=error",
            ]
        }
        emit({
            "type": "status",
            "stage": "downloading",
            "message": "Đang tải đa luồng tốc độ cao (aria2c x8)...",
        })
    if node_bin:
        base_opts["js_runtimes"] = {"node": {"path": node_bin}}
    else:
        base_opts["js_runtimes"] = {"node": {}}

    if ffmpeg_dir:
        base_opts["ffmpeg_location"] = ffmpeg_dir
        if quality != "audio":
            base_opts["merge_output_format"] = "mp4"

    proxy_url = (os.environ.get("YOUTUBE_PROXY") or os.environ.get("HTTPS_PROXY") or "").strip()
    if proxy_url:
        base_opts["proxy"] = proxy_url

    strategies = build_ytdlp_strategies(platform, cookie_file)
    all_errors: List[str] = []
    last_error = ""

    for idx, (label, extra_opts) in enumerate(strategies):
        if idx > 0:
            clean_temp_media(out_dir)
            emit({
                "type": "status",
                "stage": "info",
                "message": f"Đang thử phương thức dự phòng ({idx + 1}/{len(strategies)}: {label})...",
            })
        prefer_hls = bool(extra_opts.get("_prefer_hls"))
        clean_extra = {k: v for k, v in extra_opts.items() if not k.startswith("_")}
        ydl_opts = {**base_opts, **clean_extra}
        if platform == "youtube" and prefer_hls:
            if quality == "audio":
                ydl_opts["format"] = "ba[protocol^=m3u8]/bestaudio/best"
            elif has_ffmpeg:
                h_cap = 480 if quality == "480p" else (720 if quality == "720p" else 1080)
                ydl_opts["format"] = (
                    f"bv*[height<={h_cap}][vcodec^=avc1]+ba[protocol^=m3u8]/"
                    f"bv*[height<={h_cap}][protocol^=m3u8]+ba[protocol^=m3u8]/"
                    f"b[height<={h_cap}][ext=mp4]/best"
                )
        # Nếu lần cuối của YouTube vẫn lỗi format -> hạ format xuống progressive/best an toàn hơn
        if platform == "youtube" and idx == len(strategies) - 1 and quality != "audio":
            ydl_opts["format"] = "b[height<=720][ext=mp4]/b[ext=mp4]/b/best"

        try:
            with yt_dlp.YoutubeDL(ydl_opts) as ydl:
                info = ydl.extract_info(url, download=True)
                if not info:
                    last_error = "Không lấy được dữ liệu video từ đường link này."
                    all_errors.append(last_error)
                    continue

                final_path = find_downloaded_file(out_dir, info, ydl)
                if not final_path or not os.path.isfile(final_path):
                    last_error = "File is larger than max-filesize or no output file produced."
                    all_errors.append(last_error)
                    # Nếu bị giới hạn dung lượng -> thử hạ xuống 720p ở vòng tiếp theo
                    if quality in ("best", "1080p"):
                        base_opts["format"] = select_format_string("720p", has_ffmpeg, platform)
                    continue

                file_size = os.path.getsize(final_path)
                if file_size <= 0:
                    last_error = "File tải về bị rỗng (0 byte)."
                    all_errors.append(last_error)
                    continue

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
            last_error = str(exc).strip()
            all_errors.append(last_error)
            low_err = last_error.lower()
            # Lỗi video riêng tư / đã xóa -> dừng ngay không cần retry
            if "private video" in low_err or "this video has been removed" in low_err:
                break
            continue

    # Fallback TikWM HD (không logo) nếu yt-dlp bị TikTok chặn
    if platform == "tiktok":
        clean_temp_media(out_dir)
        tikwm_res = try_tiktok_tikwm_fallback(url, out_dir, quality, has_ffmpeg)
        if tikwm_res:
            emit(tikwm_res)
            return 0

    emit({
        "type": "error",
        "error": format_friendly_error(
            pick_most_relevant_error(all_errors, last_error),
            platform,
            has_cookies=bool(cookie_file),
            cookies_invalid=capture_logger.cookies_invalid,
        ),
    })
    return 1


if __name__ == "__main__":
    sys.exit(main())
