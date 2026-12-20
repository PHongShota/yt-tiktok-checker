#!/usr/bin/env python3
"""
Trích xuất phụ đề (transcript WebVTT) hoặc file media nhẹ (<= 8MB) từ 1 URL TikTok
để đối chiếu sâu với transcript YouTube gốc.
Ưu tiên:
  1. Lấy phụ đề WebVTT có sẵn của TikTok (nhanh ~1-2s, 0 MB tải media).
  2. Nếu không có phụ đề -> tải file audio/video dung lượng nhỏ nhất (<= 8MB) vào thư mục tạm
     để Gemini Multimodal nghe trực tiếp (Node.js sẽ xóa file tạm ngay sau khi gửi).
"""

import json
import os
import re
import sys
import tempfile
import urllib.request
from typing import Any, Dict, Optional

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8")

MAX_MEDIA_BYTES = 5 * 1024 * 1024  # 5 MB (tải nhanh hơn và an toàn cho RAM 512MB trên Render Free)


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
        # Loại bỏ thẻ HTML/VTT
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

        # Ưu tiên tiếng Anh / tiếng Việt / ngôn ngữ đầu tiên có sẵn
        preferred = ["eng-US", "en", "en-US", "vie-VN", "vi"]
        langs = [l for l in preferred if l in subs] + [l for l in subs.keys() if l not in preferred]

        for lang in langs[:3]:
            formats = subs.get(lang) or []
            # Ưu tiên vtt / srt
            target = next((f for f in formats if f.get("ext") in ("vtt", "srt") and f.get("url")), None)
            if not target:
                target = next((f for f in formats if f.get("url")), None)
            if not target:
                continue
            try:
                req = urllib.request.Request(
                    target["url"],
                    headers={
                        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
                    },
                )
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


def main() -> int:
    if len(sys.argv) < 2:
        print(json.dumps({"error": "Thiếu URL TikTok"}, ensure_ascii=False))
        return 1

    url = sys.argv[1].strip()
    if "tiktok.com" not in url.lower():
        print(json.dumps({"error": "URL không phải TikTok"}, ensure_ascii=False))
        return 1

    # Bỏ qua trang profile hoặc photo slideshow (không có video/audio)
    if "/photo/" in url.lower():
        print(json.dumps({"method": "none", "error": "Đây là bài đăng ảnh (/photo/), không có audio/transcript."}, ensure_ascii=False))
        return 0

    try:
        import yt_dlp
    except ImportError:
        print(json.dumps({"error": "Chưa cài yt-dlp"}, ensure_ascii=False))
        return 1

    base_opts = {
        "quiet": True,
        "no_warnings": True,
        "socket_timeout": 10,
        "retries": 0,
        "noplaylist": True,
    }

    # Bước 1: Lấy metadata + kiểm tra phụ đề text trước (không tải media)
    info: Optional[Dict[str, Any]] = None
    try:
        with yt_dlp.YoutubeDL({**base_opts, "skip_download": True}) as ydl:
            info = ydl.extract_info(url, download=False)
    except Exception as exc:
        print(json.dumps({"method": "failed", "error": f"Không đọc được clip TikTok: {str(exc)[:180]}"}, ensure_ascii=False))
        return 0

    if not info:
        print(json.dumps({"method": "failed", "error": "Không có metadata TikTok"}, ensure_ascii=False))
        return 0

    caption = str(info.get("description") or info.get("title") or "").strip()
    duration = int(info.get("duration") or 0)

    subtitle_text = try_fetch_tiktok_subtitles(info)
    if subtitle_text:
        print(
            json.dumps(
                {
                    "method": "subtitle",
                    "transcript": subtitle_text,
                    "caption": caption[:500],
                    "duration": duration,
                },
                ensure_ascii=False,
            )
        )
        return 0

    # Bước 2: Không có phụ đề text -> ưu tiên tải video nén nhỏ nhất (mp4 <= 8MB) để Gemini vừa NGHE lời thoại vừa ĐỌC chữ tiêu đề/Part in trên khung hình!
    tmp_dir = tempfile.mkdtemp(prefix="tt_verify_")
    out_tmpl = os.path.join(tmp_dir, "clip.%(ext)s")

    dl_opts = {
        **base_opts,
        "noprogress": True,
        "format": "worst[ext=mp4][filesize<5M]/worst[filesize<5M]/worstaudio[filesize<5M]/worst",
        "max_filesize": MAX_MEDIA_BYTES,
        "outtmpl": out_tmpl,
    }

    try:
        with yt_dlp.YoutubeDL(dl_opts) as ydl:
            dl_info = ydl.extract_info(url, download=True)
            filename = ydl.prepare_filename(dl_info)
            if not os.path.exists(filename):
                # Tìm file thực tế được tạo trong tmp_dir
                files = [os.path.join(tmp_dir, f) for f in os.listdir(tmp_dir)]
                filename = files[0] if files else ""

        if not filename or not os.path.exists(filename):
            print(json.dumps({"method": "failed", "error": "Clip vượt quá 8MB hoặc không tải được media."}, ensure_ascii=False))
            return 0

        file_size = os.path.getsize(filename)
        if file_size > MAX_MEDIA_BYTES or file_size == 0:
            try:
                os.remove(filename)
                os.rmdir(tmp_dir)
            except Exception:
                pass
            print(json.dumps({"method": "failed", "error": "File media quá lớn (>8MB) hoặc rỗng."}, ensure_ascii=False))
            return 0

        ext = os.path.splitext(filename)[1]
        print(
            json.dumps(
                {
                    "method": "audio_gemini",
                    "mediaPath": filename,
                    "tempDir": tmp_dir,
                    "mimeType": guess_mime_type(ext),
                    "fileSize": file_size,
                    "caption": caption[:500],
                    "duration": duration,
                },
                ensure_ascii=False,
            )
        )
        return 0
    except Exception as exc:
        try:
            for f in os.listdir(tmp_dir):
                os.remove(os.path.join(tmp_dir, f))
            os.rmdir(tmp_dir)
        except Exception:
            pass
        print(json.dumps({"method": "failed", "error": f"Không tải được audio TikTok: {str(exc)[:180]}"}, ensure_ascii=False))
        return 0


if __name__ == "__main__":
    sys.exit(main())
