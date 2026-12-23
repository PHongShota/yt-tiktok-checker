#!/usr/bin/env python3
"""
Trích xuất nhanh metadata + direct CDN stream URLs (KHÔNG tải file về ổ đĩa) theo cơ chế ytsave.to.
Dùng cho /api/download/info và /api/download/stream:
  - Progressive MP4 / TikTok / M4A audio -> direct_proxy (stream thẳng về trình duyệt sau 1-2s).
  - YouTube 1080p/720p/480p DASH -> ffmpeg_pipe (FFmpeg -c copy ghép on-the-fly, 0 MB ổ đĩa).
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
USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36"
)


def emit_json(payload: Dict[str, Any]) -> None:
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
        if len(self.warnings) < 15:
            self.warnings.append(text[:240])

    def error(self, msg: Any) -> None:
        pass


def has_local_ejs() -> bool:
    try:
        import yt_dlp_ejs  # noqa: F401
        return True
    except Exception:
        return False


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


def resolve_cookies_file(tmp_dir: str) -> Optional[str]:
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
        cookie_path = os.path.join(tmp_dir, ".cookies.txt")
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


def is_direct_http_format(fmt: Dict[str, Any]) -> bool:
    url = str(fmt.get("url") or "")
    proto = str(fmt.get("protocol") or "").lower()
    if not url.startswith(("http://", "https://")):
        return False
    if "m3u8" in proto or "dash" in proto or "rtmp" in proto:
        return False
    if ".m3u8" in url.lower() or "manifest.googlevideo.com" in url.lower():
        return False
    return proto in ("", "http", "https")


def is_hls_format(fmt: Dict[str, Any]) -> bool:
    url = str(fmt.get("url") or "")
    proto = str(fmt.get("protocol") or "").lower()
    if not url.startswith(("http://", "https://")):
        return False
    return ("m3u8" in proto) or (".m3u8" in url.lower()) or ("manifest.googlevideo.com" in url.lower())


def probe_direct_url_ok(url: str, headers: Dict[str, str], expected_size: int = 0) -> bool:
    """
    Kiểm tra nhanh (~150ms) xem URL HTTPS có truy cập được TOÀN BỘ file không (tránh bẫy 403 ở 1MB audio / 20MB video của c=VISIONOS).
    Thăm dò trực tiếp ở cuối file (tail byte) khi biết filesize, hoặc ở mốc 1.5MB nếu chưa rõ dung lượng.
    """
    try:
        if expected_size and expected_size > 200_000:
            start = max(0, int(expected_size) - 65536)
            end = int(expected_size) - 1
        else:
            start = 0
            end = 1572863
        req = urllib.request.Request(url, headers={**headers, "Range": f"bytes={start}-{end}"})
        with urllib.request.urlopen(req, timeout=5) as resp:
            if resp.status not in (200, 206):
                return False
            resp.read(4096)
            return True
    except Exception:
        return False


def pick_best_hls_audio(formats: List[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    candidates = [
        f
        for f in formats
        if is_hls_format(f)
        and f.get("vcodec") in (None, "none")
        and str(f.get("format_id") or "") not in ("", "sb0", "sb1", "sb2", "sb3")
    ]
    if not candidates:
        return None

    def score(f: Dict[str, Any]) -> Tuple[int, int, int, int, float]:
        fid = str(f.get("format_id") or "")
        base_fid = fid.split("-")[0]
        lang_pref = int(f.get("language_preference") or 0)
        note = str(f.get("format_note") or "").lower()
        is_orig = 1 if (lang_pref >= 0 and ("original" in note or "dubbed" not in note)) else 0
        # YouTube HLS AAC: 234 (high ~128k) > 233 (low ~48k)
        prefer = 2 if base_fid == "234" else (1 if base_fid == "233" else 0)
        abr = float(f.get("abr") or f.get("tbr") or 0)
        return (1 if lang_pref >= 0 else 0, lang_pref, is_orig, prefer, abr)

    candidates.sort(key=score, reverse=True)
    return candidates[0]


def pick_best_hls_video_for_height(
    formats: List[Dict[str, Any]],
    target_height: int,
    exact: bool = True,
) -> Optional[Dict[str, Any]]:
    candidates = []
    for f in formats:
        if not is_hls_format(f):
            continue
        if f.get("vcodec") in (None, "none"):
            continue
        h = f.get("height")
        if not isinstance(h, (int, float)) or h <= 0:
            continue
        h_int = int(h)
        if exact:
            if abs(h_int - target_height) > 40:
                continue
        else:
            if h_int > target_height + 40:
                continue
        candidates.append(f)
    if not candidates:
        return None

    def score(f: Dict[str, Any]) -> Tuple[int, int, float]:
        vcodec = str(f.get("vcodec") or "").lower()
        is_h264 = 2 if vcodec.startswith("avc1") else 0
        fps = int(f.get("fps") or 0)
        tbr = float(f.get("tbr") or f.get("vbr") or 0)
        return (is_h264, min(fps, 60), tbr)

    candidates.sort(key=score, reverse=True)
    return candidates[0]


def estimate_size(fmt: Dict[str, Any], duration: float) -> int:
    for key in ("filesize", "filesize_approx"):
        val = fmt.get(key)
        if isinstance(val, (int, float)) and val > 0:
            return int(val)
    tbr = fmt.get("tbr") or fmt.get("vbr") or fmt.get("abr")
    if isinstance(tbr, (int, float)) and tbr > 0 and duration > 0:
        return int(tbr * 1000 / 8 * duration)
    return 0


def clean_headers(raw: Any) -> Dict[str, str]:
    if not isinstance(raw, dict):
        return {"User-Agent": USER_AGENT}
    out: Dict[str, str] = {}
    for k, v in raw.items():
        if v is None:
            continue
        ks = str(k).strip()
        if ks.lower() in ("host", "content-length", "accept-encoding"):
            continue
        out[ks] = str(v)
    if not any(k.lower() == "user-agent" for k in out):
        out["User-Agent"] = USER_AGENT
    return out


def pick_best_audio_m4a(formats: List[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    candidates = [
        f
        for f in formats
        if is_direct_http_format(f)
        and f.get("acodec") not in (None, "none")
        and f.get("vcodec") in (None, "none")
    ]
    if not candidates:
        return None

    def score(f: Dict[str, Any]) -> Tuple[int, int, int, int, int, float]:
        ext = str(f.get("ext") or "").lower()
        acodec = str(f.get("acodec") or "").lower()
        is_m4a = 1 if (ext == "m4a" or acodec.startswith("mp4a")) else 0
        lang_pref = int(f.get("language_preference") or 0)
        # Ưu tiên stereo (<=2 kênh) để tương thích 100% CapCut/Premiere/điện thoại và nhẹ hơn 5.1 surround
        ch = f.get("audio_channels")
        is_stereo = 1 if (not isinstance(ch, (int, float)) or ch <= 2) else 0
        # Ưu tiên bản ngôn ngữ gốc (không phải audio track dub phụ nếu có format_note)
        note = str(f.get("format_note") or "").lower()
        is_original = 1 if ("original" in note or "dubbed" not in note) else 0
        abr = float(f.get("abr") or f.get("tbr") or 0)
        return (1 if lang_pref >= 0 else 0, lang_pref, is_m4a, is_original, is_stereo, abr)

    candidates.sort(key=score, reverse=True)
    return candidates[0]


def pick_best_video_for_height(
    formats: List[Dict[str, Any]],
    target_height: int,
    exact: bool = True,
) -> Optional[Dict[str, Any]]:
    candidates = []
    for f in formats:
        if not is_direct_http_format(f):
            continue
        if f.get("vcodec") in (None, "none"):
            continue
        if f.get("acodec") not in (None, "none"):
            continue
        h = f.get("height")
        if not isinstance(h, (int, float)) or h <= 0:
            continue
        h_int = int(h)
        if exact:
            if abs(h_int - target_height) > 40:
                continue
        else:
            if h_int > target_height + 40:
                continue
        candidates.append(f)

    if not candidates:
        return None

    def score(f: Dict[str, Any]) -> Tuple[int, int, int, float]:
        ext = str(f.get("ext") or "").lower()
        vcodec = str(f.get("vcodec") or "").lower()
        # Ưu tiên MP4 H.264 (avc1) vì mux -c copy sang MP4 cực nhanh và tương thích mọi thiết bị
        is_h264 = 2 if vcodec.startswith("avc1") else (1 if ext == "mp4" else 0)
        is_mp4 = 1 if ext == "mp4" else 0
        fps = int(f.get("fps") or 0)
        tbr = float(f.get("tbr") or f.get("vbr") or 0)
        return (is_h264, is_mp4, min(fps, 60), tbr)

    candidates.sort(key=score, reverse=True)
    return candidates[0]


def pick_progressive_formats(formats: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    progs = [
        f
        for f in formats
        if is_direct_http_format(f)
        and f.get("vcodec") not in (None, "none")
        and f.get("acodec") not in (None, "none")
    ]

    def score(f: Dict[str, Any]) -> Tuple[int, int, float]:
        ext = str(f.get("ext") or "").lower()
        is_mp4 = 1 if ext == "mp4" else 0
        h = int(f.get("height") or 0)
        tbr = float(f.get("tbr") or 0)
        return (is_mp4, h, tbr)

    progs.sort(key=score, reverse=True)
    return progs


def build_curated_formats(
    info: Dict[str, Any],
    platform: str,
    has_ffmpeg: bool,
) -> List[Dict[str, Any]]:
    raw_formats = info.get("formats") or []
    # Một số nền tảng trả về url trực tiếp ở top-level info thay vì list formats
    if not raw_formats and info.get("url"):
        raw_formats = [info]

    duration = float(info.get("duration") or 0)
    title = str(info.get("title") or info.get("id") or "video").strip()
    vid_id = str(info.get("id") or "").strip()
    safe_title = sanitize_filename(title, fallback=vid_id or "video")
    suffix = f"_{vid_id}" if vid_id and vid_id not in safe_title else ""

    curated: List[Dict[str, Any]] = []
    progs = pick_progressive_formats(raw_formats)
    best_audio = pick_best_audio_m4a(raw_formats)
    hls_audio = pick_best_hls_audio(raw_formats) if platform == "youtube" else None
    audio_is_hls = False

    # Kiểm tra tường 403 ở cuối file trên YouTube (vd client c=VISIONOS) -> tự động chuyển audio sang HLS 234 siêu ổn định!
    if platform == "youtube" and has_ffmpeg:
        if best_audio and hls_audio:
            a_hdrs = clean_headers(best_audio.get("http_headers") or info.get("http_headers"))
            a_expected = int(best_audio.get("filesize") or best_audio.get("filesize_approx") or 0)
            if not probe_direct_url_ok(best_audio["url"], a_hdrs, a_expected):
                best_audio = hls_audio
                audio_is_hls = True
        elif not best_audio and hls_audio:
            best_audio = hls_audio
            audio_is_hls = True

    if platform == "youtube":
        # 1. Các mức chất lượng video: 1080p, 720p, 480p, 360p
        prog_by_height: Dict[int, Dict[str, Any]] = {}
        for p in progs:
            h = int(p.get("height") or 0)
            if h > 0 and str(p.get("ext") or "").lower() == "mp4":
                for bucket in (1080, 720, 480, 360):
                    if abs(h - bucket) <= 40 and bucket not in prog_by_height:
                        prog_by_height[bucket] = p

        # Kiểm tra nhanh 1 lần xem video HTTPS 1080p/720p có bị 403 wall không
        https_video_blocked: Optional[bool] = None

        for target_h, q_key, label in (
            (1080, "1080p", "1080p Full HD (MP4)"),
            (720, "720p", "720p HD (MP4)"),
            (480, "480p", "480p SD (MP4)"),
            (360, "360p", "360p Tức thì (MP4)"),
        ):
            # Nếu có bản progressive MP4 sẵn (ví dụ 720p itag=22 hoặc 360p itag=18) -> ưu tiên direct_proxy!
            prog = prog_by_height.get(target_h)
            if prog:
                size = estimate_size(prog, duration)
                curated.append({
                    "id": q_key,
                    "quality": q_key,
                    "label": label,
                    "resolution": f"{int(prog.get('height') or target_h)}p",
                    "ext": "mp4",
                    "fileSize": size,
                    "fileName": f"{safe_title}{suffix}_{target_h}p.mp4",
                    "mode": "direct_proxy",
                    "videoUrl": prog["url"],
                    "audioUrl": None,
                    "headers": clean_headers(prog.get("http_headers") or info.get("http_headers")),
                    "fps": prog.get("fps"),
                    "vcodec": prog.get("vcodec"),
                    "acodec": prog.get("acodec"),
                })
                continue

            # Nếu có ffmpeg + audio -> ghép DASH/HLS on-the-fly (0 MB ổ đĩa)
            if has_ffmpeg and best_audio and target_h >= 480:
                vid = pick_best_video_for_height(raw_formats, target_h, exact=True)
                hls_vid = pick_best_hls_video_for_height(raw_formats, target_h, exact=True)
                video_is_hls = False

                if vid and hls_vid:
                    if https_video_blocked is None:
                        v_hdrs = clean_headers(vid.get("http_headers") or info.get("http_headers"))
                        v_expected = int(vid.get("filesize") or vid.get("filesize_approx") or 0)
                        https_video_blocked = not probe_direct_url_ok(vid["url"], v_hdrs, v_expected)
                    if https_video_blocked:
                        vid = hls_vid
                        video_is_hls = True
                elif not vid and hls_vid:
                    vid = hls_vid
                    video_is_hls = True

                if vid:
                    v_size = estimate_size(vid, duration)
                    a_size = estimate_size(best_audio, duration)
                    curated.append({
                        "id": q_key,
                        "quality": q_key,
                        "label": label,
                        "resolution": f"{int(vid.get('height') or target_h)}p",
                        "ext": "mp4",
                        "fileSize": (v_size + a_size) if (v_size and a_size) else v_size,
                        "fileName": f"{safe_title}{suffix}_{target_h}p.mp4",
                        "mode": "ffmpeg_pipe",
                        "videoUrl": vid["url"],
                        "audioUrl": best_audio["url"],
                        "videoIsHls": video_is_hls,
                        "audioIsHls": audio_is_hls,
                        "videoFallbackUrl": hls_vid["url"] if (hls_vid and not video_is_hls) else None,
                        "audioFallbackUrl": hls_audio["url"] if (hls_audio and not audio_is_hls) else None,
                        "headers": clean_headers(vid.get("http_headers") or info.get("http_headers")),
                        "audioHeaders": clean_headers(best_audio.get("http_headers") or info.get("http_headers")),
                        "videoSize": v_size,
                        "audioSize": a_size,
                        "fps": vid.get("fps"),
                        "vcodec": vid.get("vcodec"),
                        "acodec": best_audio.get("acodec"),
                    })

        # Nếu video YouTube gốc có độ phân giải lạ (ví dụ video dọc Shorts 1920x1080 hoặc 540p) mà chưa bắt được 1080/720/480
        if not curated and has_ffmpeg and best_audio:
            vid = pick_best_video_for_height(raw_formats, 1080, exact=False)
            hls_vid = pick_best_hls_video_for_height(raw_formats, 1080, exact=False)
            video_is_hls = False
            if not vid and hls_vid:
                vid = hls_vid
                video_is_hls = True
            if vid:
                h_actual = int(vid.get("height") or 720)
                v_size = estimate_size(vid, duration)
                a_size = estimate_size(best_audio, duration)
                curated.append({
                    "id": "best",
                    "quality": "best",
                    "label": f"{h_actual}p MP4",
                    "resolution": f"{h_actual}p",
                    "ext": "mp4",
                    "fileSize": (v_size + a_size) if (v_size and a_size) else v_size,
                    "fileName": f"{safe_title}{suffix}.mp4",
                    "mode": "ffmpeg_pipe",
                    "videoUrl": vid["url"],
                    "audioUrl": best_audio["url"],
                    "videoIsHls": video_is_hls,
                    "audioIsHls": audio_is_hls,
                    "videoFallbackUrl": hls_vid["url"] if (hls_vid and not video_is_hls) else None,
                    "audioFallbackUrl": hls_audio["url"] if (hls_audio and not audio_is_hls) else None,
                    "headers": clean_headers(vid.get("http_headers") or info.get("http_headers")),
                    "audioHeaders": clean_headers(best_audio.get("http_headers") or info.get("http_headers")),
                    "videoSize": v_size,
                    "audioSize": a_size,
                    "fps": vid.get("fps"),
                    "vcodec": vid.get("vcodec"),
                    "acodec": best_audio.get("acodec"),
                })

        # 2. Luôn thêm tùy chọn Audio M4A (stream thẳng hoặc ghép HLS AAC on-the-fly nếu bị tường 403)
        if best_audio:
            a_ext = "m4a" if str(best_audio.get("ext") or "").lower() in ("m4a", "mp4") else str(best_audio.get("ext") or "m4a")
            curated.append({
                "id": "audio",
                "quality": "audio",
                "label": f"Chỉ âm thanh ({a_ext.upper()} gốc)",
                "resolution": "Audio",
                "ext": a_ext,
                "fileSize": estimate_size(best_audio, duration),
                "fileName": f"{safe_title}{suffix}.{a_ext}",
                "mode": "ffmpeg_pipe" if audio_is_hls else "direct_proxy",
                "videoUrl": best_audio["url"],
                "audioUrl": None,
                "videoIsHls": audio_is_hls,
                "audioIsHls": audio_is_hls,
                "audioFallbackUrl": hls_audio["url"] if (hls_audio and not audio_is_hls) else None,
                "headers": clean_headers(best_audio.get("http_headers") or info.get("http_headers")),
                "fps": None,
                "vcodec": "none",
                "acodec": best_audio.get("acodec"),
            })
    else:
        # TikTok / Facebook / Instagram / Douyin / X...
        if progs:
            best_p = progs[0]
            h = int(best_p.get("height") or 0)
            ext = str(best_p.get("ext") or "mp4").lower()
            curated.append({
                "id": "best",
                "quality": "best",
                "label": f"{h}p MP4 (Tốt nhất)" if h > 0 else "Video MP4 (Tốt nhất)",
                "resolution": f"{h}p" if h > 0 else "HD",
                "ext": ext,
                "fileSize": estimate_size(best_p, duration),
                "fileName": f"{safe_title}{suffix}.{ext}",
                "mode": "direct_proxy",
                "videoUrl": best_p["url"],
                "audioUrl": None,
                "headers": clean_headers(best_p.get("http_headers") or info.get("http_headers")),
                "fps": best_p.get("fps"),
                "vcodec": best_p.get("vcodec"),
                "acodec": best_p.get("acodec"),
            })
        elif has_ffmpeg and best_audio:
            vid = pick_best_video_for_height(raw_formats, 1080, exact=False)
            if vid:
                h = int(vid.get("height") or 0)
                v_size = estimate_size(vid, duration)
                a_size = estimate_size(best_audio, duration)
                curated.append({
                    "id": "best",
                    "quality": "best",
                    "label": f"{h}p MP4 (HD)" if h > 0 else "Video MP4 (HD)",
                    "resolution": f"{h}p" if h > 0 else "HD",
                    "ext": "mp4",
                    "fileSize": (v_size + a_size) if (v_size and a_size) else v_size,
                    "fileName": f"{safe_title}{suffix}.mp4",
                    "mode": "ffmpeg_pipe",
                    "videoUrl": vid["url"],
                    "audioUrl": best_audio["url"],
                    "headers": clean_headers(vid.get("http_headers") or info.get("http_headers")),
                    "audioHeaders": clean_headers(best_audio.get("http_headers") or info.get("http_headers")),
                    "videoSize": v_size,
                    "audioSize": a_size,
                    "fps": vid.get("fps"),
                    "vcodec": vid.get("vcodec"),
                    "acodec": best_audio.get("acodec"),
                })

        if best_audio:
            a_ext = str(best_audio.get("ext") or "m4a").lower()
            curated.append({
                "id": "audio",
                "quality": "audio",
                "label": f"Chỉ âm thanh ({a_ext.upper()})",
                "resolution": "Audio",
                "ext": a_ext,
                "fileSize": estimate_size(best_audio, duration),
                "fileName": f"{safe_title}{suffix}.{a_ext}",
                "mode": "direct_proxy",
                "videoUrl": best_audio["url"],
                "audioUrl": None,
                "headers": clean_headers(best_audio.get("http_headers") or info.get("http_headers")),
                "fps": None,
                "vcodec": "none",
                "acodec": best_audio.get("acodec"),
            })

    return curated


def build_strategies(platform: str, cookie_file: Optional[str]) -> List[Tuple[str, Dict[str, Any]]]:
    if platform == "youtube":
        strategies: List[Tuple[str, Dict[str, Any]]] = []
        if cookie_file:
            strategies.append(("YouTube (Cookies)", {"cookiefile": cookie_file}))
            strategies.append((
                "YouTube TV + Cookies",
                {"cookiefile": cookie_file, "extractor_args": {"youtube": {"player_client": ["tv_downgraded", "web"]}}},
            ))
        # Dự phòng không cookie (trên Render chỉ thử nhanh tránh dính timeout 45s vì CPU 0.1 core)
        strategies.append(("YouTube chuẩn", {}))
        if not IS_RENDER:
            strategies.append((
                "YouTube TV / Web",
                {"extractor_args": {"youtube": {"player_client": ["tv_downgraded", "web"]}}},
            ))
        strategies.append((
            "YouTube Android VR",
            {"extractor_args": {"youtube": {"player_client": ["android_vr"]}}},
        ))
        return strategies

    if platform == "tiktok":
        return [
            ("TikTok chuẩn", {}),
            ("TikTok Mobile", {"extractor_args": {"tiktok": {"api_hostname": "api22-normal-c-useast2a.tiktokv.com"}}}),
        ]

    return [("Mặc định", {})]


def pick_most_relevant_error(errors: List[str], fallback: str) -> str:
    """Không để lỗi phụ từ fallback cuối (vd: Failed to extract any player response) che mất lỗi gốc (bot/cookie)."""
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
            "Cookie YouTube đã hết hạn / bị trình duyệt xoay vòng (rotated)! "
            "Hãy mở Cửa sổ Ẩn danh → đăng nhập YouTube phụ → vào youtube.com/robots.txt → "
            "Export cookies.txt → đóng ngay cửa sổ ẩn danh rồi nạp lại trong Cài đặt."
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
                "Hãy thêm YOUTUBE_COOKIES_BASE64 trên Render (hoặc nạp cookies.txt trong Cài đặt), "
                "hoặc chạy app trên máy tính (local) để tải bình thường."
            )
        return "YouTube yêu cầu xác minh đăng nhập với video/IP này. Hãy thêm cookies.txt."
    if platform == "youtube" and "failed to extract any player response" in low:
        if IS_RENDER:
            return (
                "YouTube đang chặn phản hồi tải video từ IP máy chủ Render (hoặc cookie YouTube đã hết hạn). "
                "Hãy cập nhật lại cookies.txt mới (xuất từ Cửa sổ Ẩn danh → youtube.com/robots.txt rồi đóng ngay) "
                "vào Cài đặt / YOUTUBE_COOKIES_BASE64, hoặc chạy tool trên máy tính (local)."
            )
        return (
            "YouTube không trả về player response cho video này (có thể bị giới hạn IP/cookie). "
            "Hãy thử thêm cookies.txt mới trong Cài đặt hoặc thử lại sau vài giây."
        )
    if "private video" in low or "this video is private" in low:
        return "Video này đang ở chế độ Riêng tư (Private), không thể tải."
    if "video unavailable" in low or "not available" in low:
        return "Video không khả dụng, đã bị xóa hoặc bị giới hạn quốc gia."
    return f"Không thể phân tích link video: {msg[:240]}"


def main() -> int:
    if len(sys.argv) < 2:
        emit_json({"ok": False, "error": "Thiếu tham số URL."})
        return 1

    url = sys.argv[1].strip()
    if "tiktok.com" in url.lower() and "/photo/" in url.lower():
        emit_json({"ok": False, "error": "Bài đăng TikTok này là dạng ảnh (/photo/), không phải video để tải."})
        return 1

    try:
        import yt_dlp
    except ImportError:
        emit_json({"ok": False, "error": "Máy chủ chưa cài yt-dlp."})
        return 1

    platform = detect_platform(url)
    has_ffmpeg = bool(find_ffmpeg_dir())
    node_bin = find_node_bin()
    capture_logger = _CaptureLogger()

    tmp_dir = tempfile.mkdtemp(prefix="yt_resolve_")
    try:
        cookie_file = resolve_cookies_file(tmp_dir)
        proxy_url = (os.environ.get("YOUTUBE_PROXY") or os.environ.get("HTTPS_PROXY") or "").strip()
        base_opts: Dict[str, Any] = {
            "quiet": True,
            "no_warnings": False,
            "skip_download": True,
            "noplaylist": True,
            "ignore_no_formats_error": True,
            "socket_timeout": 10 if IS_RENDER else 15,
            "retries": 0 if IS_RENDER else 1,
            "extractor_retries": 0,
            "logger": capture_logger,
            "http_headers": {"User-Agent": USER_AGENT},
        }
        if proxy_url:
            base_opts["proxy"] = proxy_url
        # Chỉ dùng remote_components khi chưa cài sẵn yt-dlp-ejs local (tránh tải GitHub chậm)
        if not has_local_ejs():
            base_opts["remote_components"] = ["ejs:github"]
        if node_bin:
            base_opts["js_runtimes"] = {"node": {"path": node_bin}}
        else:
            base_opts["js_runtimes"] = {"node": {}}

        strategies = build_strategies(platform, cookie_file)
        all_errors: List[str] = []
        last_error = ""
        started_ts = time.monotonic()
        soft_deadline_sec = 32.0 if IS_RENDER else 42.0

        fallback_payload: Optional[Dict[str, Any]] = None

        for idx, (_label, extra_opts) in enumerate(strategies):
            if idx > 0 and (time.monotonic() - started_ts) >= soft_deadline_sec:
                break
            # Nếu đã có kết quả HLS dự phòng, chỉ thử thêm tối đa 1 strategy không cookie (TVHTML5) để săn link HTTPS 206 siêu tốc!
            if fallback_payload is not None and "cookiefile" in extra_opts:
                continue
            # Nếu strategy 1 đã báo cookie hết hạn/xoay vòng -> bỏ qua luôn các strategy cookie còn lại
            if idx > 0 and capture_logger.cookies_invalid and "cookiefile" in extra_opts:
                continue
            ydl_opts = {**base_opts, **extra_opts}
            try:
                with yt_dlp.YoutubeDL(ydl_opts) as ydl:
                    info = ydl.extract_info(url, download=False)
                if not info or not isinstance(info, dict):
                    last_error = "Không lấy được thông tin video."
                    all_errors.append(last_error)
                    continue

                formats = build_curated_formats(info, platform, has_ffmpeg)
                if not formats:
                    last_error = "Không tìm thấy định dạng tải trực tiếp phù hợp."
                    all_errors.append(last_error)
                    continue

                payload = {
                    "ok": True,
                    "title": str(info.get("title") or info.get("id") or "video").strip(),
                    "id": str(info.get("id") or "").strip(),
                    "thumbnail": info.get("thumbnail") or None,
                    "duration": int(info.get("duration") or 0),
                    "platform": platform,
                    "uploader": info.get("uploader") or info.get("channel") or None,
                    "hasFfmpeg": has_ffmpeg,
                    "formats": formats,
                }

                # Trên máy local: nếu strategy cookie bị YouTube 403 HTTPS -> phải dùng HLS, hãy thử nhanh thêm YouTube chuẩn (TVHTML5 không cookie)
                # vì TVHTML5 thường trả về trực tiếp HTTPS 137 + 140 không 403 (tải nhanh gấp 5-10x so với HLS!).
                primary_vid = next((f for f in formats if f.get("quality") in ("1080p", "720p", "best")), None)
                is_hls_fallback = bool(primary_vid and (primary_vid.get("videoIsHls") or primary_vid.get("audioIsHls")))
                if (
                    platform == "youtube"
                    and not IS_RENDER
                    and is_hls_fallback
                    and "cookiefile" in extra_opts
                    and fallback_payload is None
                ):
                    fallback_payload = payload
                    continue

                # Nếu đã có fallback_payload và vòng thử không cookie này KHÔNG tốt hơn (vẫn HLS) -> dùng lại fallback_payload
                if fallback_payload is not None and is_hls_fallback:
                    emit_json(fallback_payload)
                    return 0

                emit_json(payload)
                return 0
            except Exception as exc:
                last_error = str(exc).strip()
                all_errors.append(last_error)
                low_err = last_error.lower()
                if "private video" in low_err or "this video has been removed" in low_err:
                    break
                continue

        if fallback_payload is not None:
            emit_json(fallback_payload)
            return 0

        emit_json({
            "ok": False,
            "error": format_friendly_error(
                pick_most_relevant_error(all_errors, last_error),
                platform,
                has_cookies=bool(cookie_file),
                cookies_invalid=capture_logger.cookies_invalid,
            ),
        })
        return 1
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
