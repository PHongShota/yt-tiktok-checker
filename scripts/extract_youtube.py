#!/usr/bin/env python3
"""
Trích xuất metadata và transcript từ một video YouTube không cần YouTube Data API key.
Sử dụng yt-dlp + youtube-transcript-api (có fallback sang phụ đề yt-dlp nếu cần).
"""

import html
import json
import os
import re
import sys
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Tuple

# Đảm bảo stdout luôn xuất UTF-8 trên Windows
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8")


def extract_video_id(raw_url: str) -> Optional[str]:
    raw_url = raw_url.strip()
    if re.fullmatch(r"[A-Za-z0-9_-]{11}", raw_url):
        return raw_url
    patterns = [
        r"(?:v=|\/v\/|\/embed\/|\/shorts\/|\/live\/|youtu\.be\/)([A-Za-z0-9_-]{11})",
    ]
    for pattern in patterns:
        m = re.search(pattern, raw_url)
        if m:
            return m.group(1)
    return None


def detect_official_tiktok(description: str) -> Tuple[Optional[str], Optional[str]]:
    if not description:
        return None, None

    # 1. URL chuẩn tiktok.com/@handle
    m = re.search(
        r"https?://(?:www\.|m\.)?tiktok\.com/@([A-Za-z0-9_.]{2,30})",
        description,
        re.IGNORECASE,
    )
    if m:
        handle = m.group(1).rstrip(".")
        return f"@{handle}", f"https://www.tiktok.com/@{handle}"

    # 2. Dạng văn bản "TikTok: @handle" hoặc "TikTok - handle"
    m2 = re.search(
        r"(?i)(?:tiktok|tik\s*tok)\s*[:\-–|]\s*@?([A-Za-z0-9_.]{2,30})",
        description,
    )
    if m2:
        candidate = m2.group(1).rstrip(".")
        if candidate.lower() not in {"http", "https", "www", "com", "vm", "vt", "tiktok", "link"}:
            return f"@{candidate}", f"https://www.tiktok.com/@{candidate}"

    # 3. Link rút gọn vm.tiktok.com / vt.tiktok.com
    m3 = re.search(
        r"(https?://(?:vm|vt)\.tiktok\.com/[A-Za-z0-9]+/?)",
        description,
        re.IGNORECASE,
    )
    if m3:
        return None, m3.group(1)

    return None, None


def clean_caption_text(text: str) -> str:
    text = re.sub(r"<[^>]+>", " ", text)
    text = text.replace("\n", " ").replace("\r", " ")
    text = re.sub(r"\s+", " ", text).strip()
    return text


def fetch_transcript_via_api(video_id: str) -> Tuple[List[Dict[str, Any]], Optional[str], str]:
    try:
        from youtube_transcript_api import YouTubeTranscriptApi
    except ImportError:
        return [], None, "none"

    try:
        # Hỗ trợ cả youtube-transcript-api >= 1.0 (instance method) và < 1.0 (classmethod)
        api = YouTubeTranscriptApi()
        if hasattr(api, "list"):
            transcript_list = api.list(video_id)
        else:
            transcript_list = YouTubeTranscriptApi.list_transcripts(video_id)

        selected = None
        source_type = "auto"

        # Ưu tiên phụ đề thủ công (vi, en, hoặc ngôn ngữ gốc đầu tiên)
        preferred_langs = ["vi", "en", "en-US", "en-GB"]
        try:
            selected = transcript_list.find_manually_created_transcript(preferred_langs)
            source_type = "manual"
        except Exception:
            pass

        if selected is None:
            for tr in transcript_list:
                if not getattr(tr, "is_generated", True):
                    selected = tr
                    source_type = "manual"
                    break

        # Fallback phụ đề tự động
        if selected is None:
            try:
                selected = transcript_list.find_generated_transcript(preferred_langs)
                source_type = "auto"
            except Exception:
                pass

        if selected is None:
            for tr in transcript_list:
                selected = tr
                source_type = "auto" if getattr(tr, "is_generated", True) else "manual"
                break

        if selected is None:
            return [], None, "none"

        fetched = selected.fetch()
        segments: List[Dict[str, Any]] = []
        for item in fetched:
            if isinstance(item, dict):
                text = clean_caption_text(str(item.get("text", "")))
                start = float(item.get("start", 0.0))
                dur = float(item.get("duration", 0.0))
            else:
                text = clean_caption_text(str(getattr(item, "text", "")))
                start = float(getattr(item, "start", 0.0))
                dur = float(getattr(item, "duration", 0.0))
            if text:
                segments.append({"start": start, "duration": dur, "text": text})

        lang = getattr(selected, "language_code", None)
        return segments, lang, source_type
    except Exception:
        return [], None, "none"


def fetch_transcript_via_ytdlp_info(info: Dict[str, Any]) -> Tuple[List[Dict[str, Any]], Optional[str], str]:
    sub_sources = [
        ("manual", info.get("subtitles") or {}),
        ("yt-dlp", info.get("automatic_captions") or {}),
    ]
    preferred_langs = ["vi", "en", "en-orig", "en-US"]

    for source_label, subs_dict in sub_sources:
        if not isinstance(subs_dict, dict) or not subs_dict:
            continue

        lang_order = [l for l in preferred_langs if l in subs_dict] + [
            l for l in subs_dict.keys() if l not in preferred_langs
        ]

        for lang in lang_order[:3]:
            formats = subs_dict.get(lang) or []
            json3_fmt = next((f for f in formats if f.get("ext") == "json3" and f.get("url")), None)
            if not json3_fmt:
                continue
            try:
                req = urllib.request.Request(
                    json3_fmt["url"],
                    headers={"User-Agent": "Mozilla/5.0"},
                )
                with urllib.request.urlopen(req, timeout=10) as resp:
                    payload = json.loads(resp.read().decode("utf-8", errors="ignore"))
                segments: List[Dict[str, Any]] = []
                for ev in payload.get("events", []):
                    segs = ev.get("segs")
                    if not segs:
                        continue
                    text = clean_caption_text("".join(s.get("utf8", "") for s in segs))
                    if not text:
                        continue
                    start_ms = ev.get("tStartMs", 0)
                    dur_ms = ev.get("dDurationMs", 0)
                    segments.append({
                        "start": float(start_ms) / 1000.0,
                        "duration": float(dur_ms) / 1000.0,
                        "text": text,
                    })
                if segments:
                    return segments, lang, source_label
            except Exception:
                continue

    return [], None, "none"


def build_transcript_slices(segments: List[Dict[str, Any]]) -> Tuple[str, str, str, str]:
    if not segments:
        return "", "", "", ""

    def join_dedup(items: List[Dict[str, Any]], max_chars: int) -> str:
        out: List[str] = []
        total = 0
        prev = ""
        for item in items:
            t = item["text"]
            if t == prev:
                continue
            prev = t
            if total + len(t) + 1 > max_chars:
                remaining = max_chars - total
                if remaining > 20:
                    out.append(t[:remaining].rstrip() + "...")
                break
            out.append(t)
            total += len(t) + 1
        return " ".join(out).strip()

    hook_segs = [s for s in segments if s["start"] <= 16.0]
    intro_segs = [s for s in segments if s["start"] <= 62.0]

    hook_15s = join_dedup(hook_segs, 450)
    intro_60s = join_dedup(intro_segs, 1400)

    # Giữ toàn bộ transcript (tối đa 14,000 ký tự) để đối chiếu chính xác cả Part 1, Part 2, Part 3...
    full_transcript = join_dedup(segments, 14000)
    if len(full_transcript) <= 2400:
        summary_excerpt = full_transcript
    else:
        head = full_transcript[:1100].strip()
        mid_start = max(1100, len(full_transcript) // 2 - 350)
        mid = full_transcript[mid_start : mid_start + 700].strip()
        tail = full_transcript[-600:].strip()
        summary_excerpt = f"{head}\n[...]\n{mid}\n[...]\n{tail}"

    return hook_15s, intro_60s, summary_excerpt, full_transcript


def compute_age_hours(upload_date_str: Optional[str], timestamp: Optional[int]) -> Tuple[Optional[str], Optional[float], bool]:
    now = datetime.now(timezone.utc)
    if timestamp:
        try:
            dt = datetime.fromtimestamp(int(timestamp), tz=timezone.utc)
            hours = max(0.0, (now - dt).total_seconds() / 3600.0)
            return dt.strftime("%Y-%m-%d"), round(hours, 1), hours < 48.0
        except Exception:
            pass

    if upload_date_str and len(upload_date_str) == 8 and upload_date_str.isdigit():
        try:
            dt = datetime.strptime(upload_date_str, "%Y%m%d").replace(tzinfo=timezone.utc)
            hours = max(0.0, (now - dt).total_seconds() / 3600.0)
            return dt.strftime("%Y-%m-%d"), round(hours, 1), hours <= 72.0 and hours < 48.0
        except Exception:
            pass

    return None, None, False


def parse_iso_date(iso_str: Optional[str]) -> Tuple[Optional[str], Optional[int]]:
    if not iso_str:
        return None, None
    s = str(iso_str).strip()
    upload_date = s[:10].replace("-", "") if re.match(r"^\d{4}-\d{2}-\d{2}", s) else None
    ts = None
    try:
        dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
        ts = int(dt.timestamp())
    except Exception:
        pass
    return upload_date, ts


def call_innertube_player(video_id: str, client_name: str, client_version: str, user_agent: str) -> Optional[Dict[str, Any]]:
    payload = json.dumps({
        "videoId": video_id,
        "context": {
            "client": {
                "clientName": client_name,
                "clientVersion": client_version,
                "hl": "en",
                "gl": "US",
            }
        },
    }).encode("utf-8")
    req = urllib.request.Request(
        "https://www.youtube.com/youtubei/v1/player?prettyPrint=false",
        data=payload,
        headers={
            "Content-Type": "application/json",
            "User-Agent": user_agent,
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=12) as resp:
            return json.loads(resp.read().decode("utf-8", errors="ignore"))
    except Exception:
        return None


def fetch_innertube_caption_segments(caption_tracks: List[Dict[str, Any]]) -> Tuple[List[Dict[str, Any]], Optional[str], str]:
    if not caption_tracks:
        return [], None, "none"

    preferred = ["vi", "en", "en-US", "en-GB"]

    def track_priority(tr: Dict[str, Any]) -> Tuple[int, int]:
        lang = str(tr.get("languageCode") or "")
        is_auto = 1 if tr.get("kind") == "asr" else 0
        lang_rank = preferred.index(lang) if lang in preferred else (len(preferred) if lang.startswith("en") else len(preferred) + 1)
        return (is_auto, lang_rank)

    ordered = sorted(caption_tracks, key=track_priority)
    for tr in ordered[:3]:
        base_url = tr.get("baseUrl")
        if not base_url:
            continue
        try:
            req = urllib.request.Request(
                base_url,
                headers={"User-Agent": "com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip"},
            )
            with urllib.request.urlopen(req, timeout=10) as resp:
                raw_xml = resp.read().decode("utf-8", errors="ignore")
            if not raw_xml.strip().startswith("<"):
                continue
            root = ET.fromstring(raw_xml)
            segments: List[Dict[str, Any]] = []
            # Format srv3 (<p t="ms" d="ms">...</p>)
            for p in root.findall(".//p"):
                txt = clean_caption_text(html.unescape("".join(p.itertext())))
                if not txt:
                    continue
                t_ms = float(p.attrib.get("t", "0") or 0)
                d_ms = float(p.attrib.get("d", "0") or 0)
                segments.append({"start": t_ms / 1000.0, "duration": d_ms / 1000.0, "text": txt})
            # Legacy XML (<text start="sec" dur="sec">...</text>)
            if not segments:
                for node in root.findall(".//text"):
                    txt = clean_caption_text(html.unescape("".join(node.itertext())))
                    if not txt:
                        continue
                    start_s = float(node.attrib.get("start", "0") or 0)
                    dur_s = float(node.attrib.get("dur", "0") or 0)
                    segments.append({"start": start_s, "duration": dur_s, "text": txt})
            if segments:
                lang = str(tr.get("languageCode") or "") or None
                src = "auto" if tr.get("kind") == "asr" else "manual"
                return segments, lang, src
        except Exception:
            continue

    return [], None, "none"


def fetch_rss_upload_date(channel_id: Optional[str], video_id: str) -> Tuple[Optional[str], Optional[int]]:
    if not channel_id:
        return None, None
    try:
        rss_url = f"https://www.youtube.com/feeds/videos.xml?channel_id={urllib.parse.quote(channel_id)}"
        req = urllib.request.Request(rss_url, headers={"User-Agent": "Mozilla/5.0"})
        with urllib.request.urlopen(req, timeout=10) as resp:
            xml_text = resp.read().decode("utf-8", errors="ignore")
        root = ET.fromstring(xml_text)
        ns = {
            "atom": "http://www.w3.org/2005/Atom",
            "yt": "http://www.youtube.com/xml/schemas/2015",
        }
        for entry in root.findall("atom:entry", ns):
            vid_el = entry.find("yt:videoId", ns)
            if vid_el is not None and (vid_el.text or "").strip() == video_id:
                pub_el = entry.find("atom:published", ns)
                if pub_el is not None and pub_el.text:
                    return parse_iso_date(pub_el.text)
    except Exception:
        pass
    return None, None


def fetch_innertube_metadata(video_id: str) -> Tuple[Optional[Dict[str, Any]], List[Dict[str, Any]]]:
    """Lấy metadata + captionTracks trực tiếp qua YouTube InnerTube (ANDROID + WEB), ổn định hơn trên Render Cloud."""
    android_data = call_innertube_player(
        video_id,
        "ANDROID",
        "20.10.38",
        "com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip",
    )
    web_data = call_innertube_player(
        video_id,
        "WEB",
        "2.20250101.00.00",
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
    )

    vd = (android_data or {}).get("videoDetails") or (web_data or {}).get("videoDetails") or {}
    if not vd or not vd.get("title"):
        return None, []

    mf = (
        ((web_data or {}).get("microformat") or {}).get("playerMicroformatRenderer")
        or ((android_data or {}).get("microformat") or {}).get("playerMicroformatRenderer")
        or {}
    )
    pub_raw = mf.get("publishDate") or mf.get("uploadDate")
    upload_date, ts = parse_iso_date(pub_raw)

    channel_id = vd.get("channelId")
    if not upload_date and channel_id:
        upload_date, ts = fetch_rss_upload_date(channel_id, video_id)

    thumbs = (vd.get("thumbnail") or {}).get("thumbnails") or []
    best_thumb = thumbs[-1].get("url") if thumbs else f"https://i.ytimg.com/vi/{video_id}/hqdefault.jpg"

    caption_tracks = (
        (((android_data or {}).get("captions") or {}).get("playerCaptionsTracklistRenderer") or {}).get("captionTracks")
        or (((web_data or {}).get("captions") or {}).get("playerCaptionsTracklistRenderer") or {}).get("captionTracks")
        or []
    )

    info = {
        "title": vd.get("title") or "",
        "channel": vd.get("author") or "",
        "channel_id": channel_id,
        "channel_url": f"https://www.youtube.com/channel/{channel_id}" if channel_id else None,
        "upload_date": upload_date,
        "timestamp": ts,
        "view_count": int(vd.get("viewCount") or 0),
        "duration": int(vd.get("lengthSeconds") or 0),
        "thumbnail": best_thumb,
        "description": vd.get("shortDescription") or "",
        "tags": vd.get("keywords") or [],
        "chapters": [],
    }
    return info, caption_tracks


def fetch_fallback_metadata(video_id: str, canonical_url: str) -> Tuple[Optional[Dict[str, Any]], List[Dict[str, Any]]]:
    """Fallback khi yt-dlp bị YouTube giới hạn IP trên server Cloud (Render/AWS)."""
    caption_tracks: List[Dict[str, Any]] = []

    # 1. Nếu người dùng có cấu hình YOUTUBE_API_KEY (miễn phí 10,000 req/ngày) -> cực kỳ ổn định trên Cloud
    yt_api_key = os.environ.get("YOUTUBE_API_KEY", "").strip()
    if yt_api_key:
        try:
            api_url = (
                "https://www.googleapis.com/youtube/v3/videos"
                f"?part=snippet,statistics,contentDetails&id={video_id}&key={urllib.parse.quote(yt_api_key)}"
            )
            req = urllib.request.Request(api_url, headers={"User-Agent": "Mozilla/5.0"})
            with urllib.request.urlopen(req, timeout=12) as resp:
                data = json.loads(resp.read().decode("utf-8", errors="ignore"))
            items = data.get("items") or []
            if items:
                item = items[0]
                snip = item.get("snippet") or {}
                stats = item.get("statistics") or {}
                upload_date, ts = parse_iso_date(snip.get("publishedAt"))
                thumbs = snip.get("thumbnails") or {}
                thumb = (
                    (thumbs.get("high") or {}).get("url")
                    or (thumbs.get("medium") or {}).get("url")
                    or f"https://i.ytimg.com/vi/{video_id}/hqdefault.jpg"
                )
                return (
                    {
                        "title": snip.get("title") or "",
                        "channel": snip.get("channelTitle") or "",
                        "channel_id": snip.get("channelId"),
                        "channel_url": f"https://www.youtube.com/channel/{snip.get('channelId')}" if snip.get("channelId") else None,
                        "upload_date": upload_date,
                        "timestamp": ts,
                        "view_count": int(stats.get("viewCount") or 0),
                        "duration": 0,
                        "thumbnail": thumb,
                        "description": snip.get("description") or "",
                        "tags": snip.get("tags") or [],
                        "chapters": [],
                    },
                    caption_tracks,
                )
        except Exception:
            pass

    # 2. InnerTube API (ANDROID + WEB) -> lấy đủ title, ngày đăng, lượt xem, mô tả, tags và captionTracks!
    innertube_info, caption_tracks = fetch_innertube_metadata(video_id)
    if innertube_info and innertube_info.get("title"):
        return innertube_info, caption_tracks

    # 3. Fallback không cần key: YouTube oEmbed (hầu như không bao giờ bị chặn trên Cloud)
    info: Dict[str, Any] = {}
    try:
        oembed_url = f"https://www.youtube.com/oembed?url={urllib.parse.quote(canonical_url, safe='')}&format=json"
        req = urllib.request.Request(oembed_url, headers={"User-Agent": "Mozilla/5.0"})
        with urllib.request.urlopen(req, timeout=12) as resp:
            oe = json.loads(resp.read().decode("utf-8", errors="ignore"))
        info["title"] = oe.get("title") or ""
        info["channel"] = oe.get("author_name") or ""
        info["channel_url"] = oe.get("author_url")
        info["thumbnail"] = oe.get("thumbnail_url") or f"https://i.ytimg.com/vi/{video_id}/hqdefault.jpg"
    except Exception:
        return None, []

    # 4. Cố gắng đọc thêm ngày đăng / mô tả / lượt xem từ HTML trang watch (best-effort)
    try:
        req = urllib.request.Request(
            canonical_url,
            headers={"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36", "Accept-Language": "en-US,en;q=0.9"},
        )
        with urllib.request.urlopen(req, timeout=12) as resp:
            html_doc = resp.read().decode("utf-8", errors="ignore")

        m_date = re.search(r'"publishDate":"(\d{4}-\d{2}-\d{2})"', html_doc) or re.search(
            r'itemprop="datePublished"\s+content="(\d{4}-\d{2}-\d{2})"', html_doc
        )
        if m_date:
            info["upload_date"] = m_date.group(1).replace("-", "")

        m_views = re.search(r'"viewCount":"(\d+)"', html_doc)
        if m_views:
            info["view_count"] = int(m_views.group(1))

        m_dur = re.search(r'"lengthSeconds":"(\d+)"', html_doc)
        if m_dur:
            info["duration"] = int(m_dur.group(1))

        m_desc = re.search(r'"shortDescription":"((?:\\.|[^"\\])*)"', html_doc)
        if m_desc:
            try:
                info["description"] = json.loads(f'"{m_desc.group(1)}"')
            except Exception:
                pass
    except Exception:
        pass

    return info, caption_tracks


def main() -> int:
    if len(sys.argv) < 2:
        print(json.dumps({"error": "Thiếu URL video YouTube"}, ensure_ascii=False))
        return 1

    raw_url = sys.argv[1].strip()
    video_id = extract_video_id(raw_url)
    if not video_id:
        print(json.dumps({"error": f"URL YouTube không hợp lệ: {raw_url}"}, ensure_ascii=False))
        return 1

    canonical_url = f"https://www.youtube.com/watch?v={video_id}"

    info: Optional[Dict[str, Any]] = None
    innertube_captions: List[Dict[str, Any]] = []
    innertube_tried = False
    ytdlp_err: Optional[str] = None

    try:
        import yt_dlp

        ydl_opts = {
            "quiet": True,
            "no_warnings": True,
            "skip_download": True,
            "noplaylist": True,
            "socket_timeout": 20,
            "extract_flat": False,
            "extractor_args": {
                "youtube": {
                    "player_client": ["android", "ios", "tv_embedded", "web"],
                }
            },
        }
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(canonical_url, download=False)
    except Exception as exc:
        ytdlp_err = str(exc)

    if not info:
        info, innertube_captions = fetch_fallback_metadata(video_id, canonical_url)
        innertube_tried = True
    elif not info.get("upload_date") and not info.get("timestamp"):
        # Nếu yt-dlp không lấy được ngày đăng thì bù bằng InnerTube/RSS
        extra_info, extra_caps = fetch_innertube_metadata(video_id)
        innertube_tried = True
        if extra_info:
            info["upload_date"] = info.get("upload_date") or extra_info.get("upload_date")
            info["timestamp"] = info.get("timestamp") or extra_info.get("timestamp")
            if not info.get("description") and extra_info.get("description"):
                info["description"] = extra_info["description"]
            if not info.get("view_count") and extra_info.get("view_count"):
                info["view_count"] = extra_info["view_count"]
        if extra_caps:
            innertube_captions = extra_caps

    if not info:
        print(
            json.dumps(
                {"error": f"Không thể lấy dữ liệu YouTube ({video_id}): {ytdlp_err or 'Không nhận được metadata'}"},
                ensure_ascii=False,
            )
        )
        return 1

    description = str(info.get("description") or "")
    official_handle, official_url = detect_official_tiktok(description)

    upload_date_formatted, hours_since_upload, is_newer_than_48h = compute_age_hours(
        info.get("upload_date"), info.get("timestamp")
    )

    # Trích xuất transcript (Tầng 1: youtube-transcript-api -> Tầng 2: yt-dlp subtitles -> Tầng 3: InnerTube captionTracks)
    segments, lang, source_type = fetch_transcript_via_api(video_id)
    if not segments:
        segments, lang, source_type = fetch_transcript_via_ytdlp_info(info)
    if not segments:
        if not innertube_captions and not innertube_tried:
            _, innertube_captions = fetch_innertube_metadata(video_id)
        if innertube_captions:
            segments, lang, source_type = fetch_innertube_caption_segments(innertube_captions)

    hook_15s, intro_60s, summary_excerpt, full_transcript = build_transcript_slices(segments)

    thumbnails = info.get("thumbnails") or []
    best_thumb = info.get("thumbnail")
    if not best_thumb and thumbnails:
        best_thumb = thumbnails[-1].get("url")
    if not best_thumb:
        best_thumb = f"https://i.ytimg.com/vi/{video_id}/hqdefault.jpg"

    chapters = []
    for ch in (info.get("chapters") or [])[:15]:
        if isinstance(ch, dict) and ch.get("title"):
            chapters.append(str(ch["title"]))

    result = {
        "videoId": video_id,
        "url": canonical_url,
        "title": str(info.get("title") or ""),
        "channel": str(info.get("channel") or info.get("uploader") or ""),
        "channelUrl": info.get("channel_url") or info.get("uploader_url") or None,
        "uploadDate": upload_date_formatted,
        "hoursSinceUpload": hours_since_upload,
        "isNewerThan48h": is_newer_than_48h,
        "viewCount": int(info.get("view_count") or 0),
        "duration": int(info.get("duration") or 0),
        "thumbnail": best_thumb,
        "description": description[:2500],
        "tags": [str(t) for t in (info.get("tags") or [])[:15]],
        "chapters": chapters,
        "officialTikTokHandle": official_handle,
        "officialTikTokUrl": official_url,
        "hasTranscript": len(segments) > 0,
        "transcriptLanguage": lang,
        "transcriptSource": source_type,
        "hook15s": hook_15s,
        "intro60s": intro_60s,
        "summaryExcerpt": summary_excerpt,
        "fullTranscript": full_transcript,
    }

    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
