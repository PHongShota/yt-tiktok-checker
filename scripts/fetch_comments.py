#!/usr/bin/env python3
"""Fetch top-level YouTube comments sorted by top likes via yt-dlp (no YouTube API key required)."""
from __future__ import annotations

import json
import os
import sys
import tempfile
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8")


def find_cookie_file() -> str | None:
    cwd = Path.cwd()
    for candidate in (cwd / "data" / "cookies.txt", cwd / "cookies.txt"):
        try:
            if candidate.exists() and candidate.stat().st_size > 20:
                return str(candidate)
        except OSError:
            pass
    return None


def main() -> int:
    if len(sys.argv) < 2:
        print(json.dumps({"ok": False, "error": "Thiếu URL YouTube."}, ensure_ascii=False))
        return 1

    url = sys.argv[1].strip()
    try:
        max_comments = max(20, min(400, int(sys.argv[2]) if len(sys.argv) >= 3 else 200))
    except ValueError:
        max_comments = 200

    try:
        import yt_dlp
    except Exception as exc:
        print(json.dumps({"ok": False, "error": f"Thiếu thư viện yt-dlp: {exc}"}, ensure_ascii=False))
        return 1

    cookie_file = find_cookie_file()
    # max_comments list in yt-dlp Python API: [max-comments, max-parents, max-replies, max-replies-per-thread]
    # ["200", "200", "0", "0"] -> chỉ lấy tối đa 200 top-level comments, 0 replies phụ (cắt ngay không kéo thừa!)
    ydl_opts = {
        "quiet": True,
        "no_warnings": True,
        "skip_download": True,
        "getcomments": True,
        "ignoreerrors": False,
        "noplaylist": True,
        "socket_timeout": 20,
        "extractor_args": {
            "youtube": {
                "comment_sort": ["top"],
                "max_comments": [str(max_comments), str(max_comments), "0", "0"],
            }
        },
    }
    if cookie_file:
        ydl_opts["cookiefile"] = cookie_file

    try:
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(url, download=False)
    except Exception as exc:
        # Retry once without cookies if cookies expired/triggered error
        if cookie_file:
            ydl_opts.pop("cookiefile", None)
            try:
                with yt_dlp.YoutubeDL(ydl_opts) as ydl:
                    info = ydl.extract_info(url, download=False)
            except Exception as exc2:
                print(json.dumps({"ok": False, "error": f"yt-dlp không lấy được bình luận: {exc2}"}, ensure_ascii=False))
                return 1
        else:
            print(json.dumps({"ok": False, "error": f"yt-dlp không lấy được bình luận: {exc}"}, ensure_ascii=False))
            return 1

    if not isinstance(info, dict):
        print(json.dumps({"ok": False, "error": "Không đọc được dữ liệu video từ YouTube."}, ensure_ascii=False))
        return 1

    raw_comments = info.get("comments") or []
    top_comments = []
    for c in raw_comments:
        if not isinstance(c, dict):
            continue
        parent = str(c.get("parent") or "root").strip()
        if parent and parent != "root":
            # Lọc bỏ replies phụ
            continue
        text = str(c.get("text") or "").strip()
        if not text:
            continue
        like_count = c.get("like_count")
        try:
            likes = max(0, int(like_count or 0))
        except (ValueError, TypeError):
            likes = 0
        top_comments.append(
            {
                "text": text,
                "likeCount": likes,
                "author": str(c.get("author") or "").strip(),
                "isPinned": bool(c.get("is_pinned")),
            }
        )

    out = {
        "ok": True,
        "source": "yt-dlp",
        "videoId": str(info.get("id") or ""),
        "title": str(info.get("title") or ""),
        "comments": top_comments,
    }
    print(json.dumps(out, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
