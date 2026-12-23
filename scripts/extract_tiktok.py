#!/usr/bin/env python3
"""
Trích xuất phụ đề (transcript WebVTT) hoặc file media nhẹ (<= 8MB video, hoặc nén sang MP3 mono nhẹ bằng FFmpeg)
từ 1 URL TikTok để đối chiếu sâu với transcript YouTube gốc.
Ưu tiên:
  1. Lấy phụ đề WebVTT có sẵn của TikTok (nhanh ~1-2s, 0 MB tải media).
  2. Nếu không có phụ đề -> tải video mp4 nhỏ có tiếng (<= 8MB) để Gemini vừa NGHE lời thoại vừa ĐỌC chữ trên khung hình.
  3. Nếu clip dài > 8MB (VD 15-40MB) -> tải mp4 (<= 45MB) rồi dùng FFmpeg tách audio mono 32kbps (~240KB/phút)
     kèm ảnh bìa thumbnailUrl để Gemini vừa nghe đủ lời thoại vừa đọc OCR khung hình.
  4. Fallback tự động sang TikWM API khi yt-dlp bị TikTok chặn (VD status code 10231).
"""

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import urllib.parse
import urllib.request
from typing import Any, Dict, Optional

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8")

IS_RENDER = bool(os.environ.get("RENDER") or os.environ.get("RENDER_EXTERNAL_URL"))
MAX_DIRECT_VIDEO_BYTES = (6 if IS_RENDER else 10) * 1024 * 1024   # Gửi thẳng video MP4 cho Gemini nếu <= 10MB (6MB Render)
MAX_DOWNLOAD_BYTES = (28 if IS_RENDER else 50) * 1024 * 1024       # Giới hạn tải mp4 về để FFmpeg tách audio mono nhẹ
MAX_GEMINI_INLINE_BYTES = 16 * 1024 * 1024                         # Giới hạn an toàn cho inlineData Gemini
USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36"
)


def find_ffmpeg_bin() -> Optional[str]:
    env_path = (os.environ.get("FFMPEG_PATH") or "").strip()
    if env_path:
        if os.path.isfile(env_path):
            return env_path
        if os.path.isdir(env_path):
            cand = os.path.join(env_path, "ffmpeg.exe" if os.name == "nt" else "ffmpeg")
            if os.path.isfile(cand):
                return cand
    which_bin = shutil.which("ffmpeg")
    if which_bin:
        return which_bin
    script_dir = os.path.dirname(os.path.abspath(__file__))
    repo_root = os.path.abspath(os.path.join(script_dir, ".."))
    if os.name == "nt":
        local_app = os.environ.get("LOCALAPPDATA") or ""
        user_profile = os.environ.get("USERPROFILE") or ""
        for c in (
            os.path.join(repo_root, "bin", "ffmpeg.exe"),
            r"C:\ffmpeg\bin\ffmpeg.exe",
            r"C:\Program Files\ffmpeg\bin\ffmpeg.exe",
            os.path.join(local_app, "Microsoft", "WinGet", "Links", "ffmpeg.exe"),
            os.path.join(user_profile, "Documents", "TikTok_Tool_Pro", "ffmpeg.exe"),
            os.path.join(user_profile, "Documents", "Download Video Youtube", "ffmpeg.exe"),
            os.path.join(repo_root, "..", "PhongCut", "bin", "ffmpeg.exe"),
        ):
            if c and os.path.isfile(c):
                return c
    else:
        for c in (os.path.join(repo_root, "bin", "ffmpeg"), "/usr/bin/ffmpeg", "/usr/local/bin/ffmpeg"):
            if os.path.isfile(c):
                return c
    return None


def parse_vtt_to_text(vtt_content: str) -> str:
    lines = vtt_content.splitlines()
    out = []
    prev = ""
    for raw in lines:
        line = raw.strip()
        if not line:
            continue
        if line.startswith("WEBVTT") or line.startswith("NOTE") or line.startswith("Kind:") or line.startswith("Language:"):
            continue
        if "-->" in line:
            continue
        if line.isdigit():
            continue
        clean = re.sub(r"<[^>]+>", " ", line)
        clean = re.sub(r"\s+", " ", clean).strip()
        if clean and clean != prev:
            out.append(clean)
            prev = clean
    return " ".join(out).strip()


def try_fetch_tiktok_subtitles(info: Dict[str, Any]) -> Optional[str]:
    for key in ("subtitles", "automatic_captions"):
        subs = info.get(key)
        if not isinstance(subs, dict) or not subs:
            continue

        preferred = ["eng-US", "en", "en-US", "vie-VN", "vi"]
        langs = [l for l in preferred if l in subs] + [l for l in subs.keys() if l not in preferred]

        for lang in langs[:3]:
            formats = subs.get(lang) or []
            target = next((f for f in formats if f.get("ext") in ("vtt", "srt") and f.get("url")), None)
            if not target:
                target = next((f for f in formats if f.get("url")), None)
            if not target:
                continue
            try:
                req = urllib.request.Request(target["url"], headers={"User-Agent": USER_AGENT})
                with urllib.request.urlopen(req, timeout=10) as resp:
                    raw_text = resp.read().decode("utf-8", errors="ignore")
                parsed = parse_vtt_to_text(raw_text)
                if len(parsed) >= 20:
                    return parsed[:6000]
            except Exception:
                continue
    return None


def guess_mime_type(ext: str) -> str:
    ext = (ext or "").lower().lstrip(".")
    mapping = {
        "mp3": "audio/mpeg",
        "m4a": "audio/mp4",
        "aac": "audio/aac",
        "ogg": "audio/ogg",
        "opus": "audio/opus",
        "wav": "audio/wav",
        "webm": "video/webm",
        "mp4": "video/mp4",
    }
    return mapping.get(ext, "video/mp4")


def shrink_to_audio_mp3(video_path: str, tmp_dir: str, ffmpeg_bin: Optional[str]) -> Optional[str]:
    """Tách audio mono 32kbps (siêu nhẹ ~240KB/phút) từ clip dài để gửi Gemini nhanh và không bị vượt giới hạn dung lượng."""
    if not ffmpeg_bin or not os.path.isfile(video_path):
        return None
    audio_path = os.path.join(tmp_dir, "audio.mp3")
    cmd = [
        ffmpeg_bin,
        "-y",
        "-i", video_path,
        "-vn",
        "-ac", "1",
        "-ar", "16000",
        "-b:a", "32k",
        "-t", "240",
        audio_path,
    ]
    try:
        res = subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15)
        if res.returncode == 0 and os.path.isfile(audio_path) and os.path.getsize(audio_path) > 1024:
            try:
                os.remove(video_path)
            except Exception:
                pass
            return audio_path
    except Exception:
        pass
    return None


def cleanup_dir(tmp_dir: str) -> None:
    try:
        shutil.rmtree(tmp_dir, ignore_errors=True)
    except Exception:
        pass


def download_url_to_file(media_url: str, dest_path: str, max_bytes: int, referer: Optional[str] = None) -> int:
    headers = {"User-Agent": USER_AGENT}
    if referer:
        headers["Referer"] = referer
    req = urllib.request.Request(media_url, headers=headers)
    downloaded = 0
    with urllib.request.urlopen(req, timeout=18) as resp, open(dest_path, "wb") as out:
        total = int(resp.headers.get("Content-Length") or 0)
        if total > max_bytes:
            raise ValueError(f"File vượt quá giới hạn ({total} bytes)")
        while True:
            chunk = resp.read(256 * 1024)
            if not chunk:
                break
            out.write(chunk)
            downloaded += len(chunk)
            if downloaded > max_bytes:
                raise ValueError("File vượt quá giới hạn dung lượng")
    return downloaded


def try_tikwm_extract(url: str, ffmpeg_bin: Optional[str]) -> Optional[Dict[str, Any]]:
    """Fallback siêu ổn định qua TikWM API khi yt-dlp bị TikTok chặn (VD status code 10231)."""
    try:
        api_url = "https://www.tikwm.com/api/?url=" + urllib.parse.quote(url, safe="")
        req = urllib.request.Request(api_url, headers={"User-Agent": USER_AGENT, "Accept": "application/json"})
        with urllib.request.urlopen(req, timeout=12) as resp:
            payload = json.loads(resp.read().decode("utf-8", errors="ignore"))
        if payload.get("code") != 0 or not isinstance(payload.get("data"), dict):
            return None
        data = payload["data"]
        caption = str(data.get("title") or "").strip()
        duration = int(data.get("duration") or 0)
        cover_url = data.get("cover") or data.get("origin_cover") or None
        if isinstance(cover_url, str) and cover_url.startswith("/"):
            cover_url = "https://www.tikwm.com" + cover_url

        media_url = data.get("play") or data.get("wmplay") or data.get("music")
        if not media_url:
            return None
        if isinstance(media_url, str) and media_url.startswith("/"):
            media_url = "https://www.tikwm.com" + media_url

        tmp_dir = tempfile.mkdtemp(prefix="tt_verify_")
        ext = "mp3" if media_url == data.get("music") else "mp4"
        dest = os.path.join(tmp_dir, f"clip.{ext}")
        try:
            size = download_url_to_file(media_url, dest, MAX_DOWNLOAD_BYTES, referer="https://www.tikwm.com/")
            if size <= 0 or not os.path.isfile(dest):
                cleanup_dir(tmp_dir)
                return None

            final_path = dest
            if ext == "mp4" and size > MAX_DIRECT_VIDEO_BYTES:
                shrunk = shrink_to_audio_mp3(dest, tmp_dir, ffmpeg_bin)
                if shrunk:
                    final_path = shrunk
                    size = os.path.getsize(final_path)

            if size > MAX_GEMINI_INLINE_BYTES or size == 0:
                cleanup_dir(tmp_dir)
                return None

            final_ext = os.path.splitext(final_path)[1]
            return {
                "method": "audio_gemini",
                "mediaPath": final_path,
                "tempDir": tmp_dir,
                "mimeType": guess_mime_type(final_ext),
                "fileSize": size,
                "caption": caption[:500],
                "duration": duration,
                "thumbnailUrl": cover_url,
            }
        except Exception:
            cleanup_dir(tmp_dir)
            return None
    except Exception:
        return None


def main() -> int:
    if len(sys.argv) < 2:
        print(json.dumps({"error": "Thiếu URL TikTok"}, ensure_ascii=False))
        return 1

    url = sys.argv[1].strip()
    if "tiktok.com" not in url.lower():
        print(json.dumps({"error": "URL không phải TikTok"}, ensure_ascii=False))
        return 1

    if "/photo/" in url.lower():
        print(json.dumps({"method": "none", "error": "Đây là bài đăng ảnh (/photo/), không có audio/transcript."}, ensure_ascii=False))
        return 0

    ffmpeg_bin = find_ffmpeg_bin()

    try:
        import yt_dlp
    except ImportError:
        tikwm_res = try_tikwm_extract(url, ffmpeg_bin)
        if tikwm_res:
            print(json.dumps(tikwm_res, ensure_ascii=False))
            return 0
        print(json.dumps({"error": "Chưa cài yt-dlp"}, ensure_ascii=False))
        return 1

    base_opts = {
        "quiet": True,
        "no_warnings": True,
        "socket_timeout": 12,
        "retries": 1,
        "noplaylist": True,
    }

    # Bước 1: Lấy metadata + kiểm tra phụ đề text trước (không tải media)
    info: Optional[Dict[str, Any]] = None
    extract_err = ""
    try:
        with yt_dlp.YoutubeDL({**base_opts, "skip_download": True}) as ydl:
            info = ydl.extract_info(url, download=False)
    except Exception as exc:
        extract_err = str(exc)

    if not info:
        # Fallback TikWM khi yt-dlp bị TikTok chặn (VD status code 10231)
        tikwm_res = try_tikwm_extract(url, ffmpeg_bin)
        if tikwm_res:
            print(json.dumps(tikwm_res, ensure_ascii=False))
            return 0
        print(json.dumps({
            "method": "failed",
            "error": f"Không đọc được clip TikTok: {extract_err[:180]}" if extract_err else "Không có metadata TikTok",
        }, ensure_ascii=False))
        return 0

    caption = str(info.get("description") or info.get("title") or "").strip()
    duration = int(info.get("duration") or 0)
    thumbnail_url = info.get("thumbnail") or None

    subtitle_text = try_fetch_tiktok_subtitles(info)
    if subtitle_text:
        print(
            json.dumps(
                {
                    "method": "subtitle",
                    "transcript": subtitle_text,
                    "caption": caption[:500],
                    "duration": duration,
                    "thumbnailUrl": thumbnail_url,
                },
                ensure_ascii=False,
            )
        )
        return 0

    # Bước 2: Không có phụ đề text -> tải mp4 có tiếng (acodec!=none) để tránh chọn nhầm luồng video-only không tiếng!
    # Nếu clip dài > MAX_DIRECT_VIDEO_BYTES -> dùng FFmpeg tách audio mono 32kbps (~240KB/phút) + trả kèm thumbnailUrl!
    tmp_dir = tempfile.mkdtemp(prefix="tt_verify_")
    out_tmpl = os.path.join(tmp_dir, "clip.%(ext)s")

    direct_mb = max(4, int(MAX_DIRECT_VIDEO_BYTES // (1024 * 1024)))
    dl_mb = max(12, int(MAX_DOWNLOAD_BYTES // (1024 * 1024)))

    fmt_str = (
        f"worst[ext=mp4][acodec!=none][vcodec!=none][filesize<{direct_mb}M]/"
        f"worst[ext=mp4][acodec!=none][vcodec!=none][filesize<{dl_mb}M]/"
        "worst[ext=mp4][acodec!=none][vcodec!=none]/"
        "best[ext=mp4][acodec!=none]/"
        "bestaudio/worst"
    )

    dl_opts = {
        **base_opts,
        "noprogress": True,
        "format": fmt_str,
        "max_filesize": MAX_DOWNLOAD_BYTES,
        "outtmpl": out_tmpl,
    }

    try:
        with yt_dlp.YoutubeDL(dl_opts) as ydl:
            dl_info = ydl.extract_info(url, download=True)
            filename = ydl.prepare_filename(dl_info)
            if not os.path.exists(filename):
                files = [os.path.join(tmp_dir, f) for f in os.listdir(tmp_dir)]
                filename = files[0] if files else ""

        if not filename or not os.path.exists(filename):
            cleanup_dir(tmp_dir)
            tikwm_res = try_tikwm_extract(url, ffmpeg_bin)
            if tikwm_res:
                print(json.dumps(tikwm_res, ensure_ascii=False))
                return 0
            print(json.dumps({
                "method": "failed",
                "error": "Clip vượt quá giới hạn dung lượng hoặc không tải được media.",
                "thumbnailUrl": thumbnail_url,
            }, ensure_ascii=False))
            return 0

        file_size = os.path.getsize(filename)
        final_path = filename

        # Nếu file video > MAX_DIRECT_VIDEO_BYTES -> tách thành MP3 mono 32kbps siêu nhẹ bằng FFmpeg
        ext_low = os.path.splitext(filename)[1].lower()
        if file_size > MAX_DIRECT_VIDEO_BYTES and ext_low in (".mp4", ".webm", ".mov", ".mkv"):
            shrunk = shrink_to_audio_mp3(filename, tmp_dir, ffmpeg_bin)
            if shrunk:
                final_path = shrunk
                file_size = os.path.getsize(final_path)

        if file_size > MAX_GEMINI_INLINE_BYTES or file_size == 0:
            cleanup_dir(tmp_dir)
            print(json.dumps({
                "method": "failed",
                "error": "File media quá lớn (>16MB) hoặc rỗng.",
                "thumbnailUrl": thumbnail_url,
            }, ensure_ascii=False))
            return 0

        ext = os.path.splitext(final_path)[1]
        print(
            json.dumps(
                {
                    "method": "audio_gemini",
                    "mediaPath": final_path,
                    "tempDir": tmp_dir,
                    "mimeType": guess_mime_type(ext),
                    "fileSize": file_size,
                    "caption": caption[:500],
                    "duration": duration,
                    "thumbnailUrl": thumbnail_url,
                },
                ensure_ascii=False,
            )
        )
        return 0
    except Exception as exc:
        cleanup_dir(tmp_dir)
        tikwm_res = try_tikwm_extract(url, ffmpeg_bin)
        if tikwm_res:
            print(json.dumps(tikwm_res, ensure_ascii=False))
            return 0
        print(json.dumps({
            "method": "failed",
            "error": f"Không tải được audio TikTok: {str(exc)[:180]}",
            "thumbnailUrl": thumbnail_url,
        }, ensure_ascii=False))
        return 0


if __name__ == "__main__":
    sys.exit(main())
