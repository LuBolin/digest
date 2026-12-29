"""Qwen Omni watches the whole video, sound included, and returns a timestamped log of what is said and shown.

Used when Whisper hears no speech. Off unless DASHSCOPE_API_KEY is set. Any failure returns [], and the entry is written from frames alone.
"""
import base64
import json
import logging
import math
import os
import re
import subprocess
import urllib.error
import urllib.request
from pathlib import Path

from sources import SSL

log = logging.getLogger("digest")

MODEL = "qwen3.8-omni-flash"
PRICE_IN, PRICE_OUT = 0.15, 0.47  # USD per million tokens, Singapore, Dec 2026; only used for the log line
MAX_PIECE = 6_000_000  # bytes; Base64 adds a third and the API takes under 10 MB encoded

PROMPT = """Watch this video clip and log it for someone who will write a summary without seeing it.
One line per event, in time order, each starting with the time from the start of this clip as [mm:ss]:
[mm:ss] SAY: what is said, word for word in the original language, filler words dropped
[mm:ss] SEE: what the picture shows when it adds something the words don't: slides, on-screen text, code, interfaces, charts, demos, products, scene changes
Keep SEE lines short. No talking-head descriptions, no commentary, nothing else."""

LINE_RE = re.compile(r"^\s*\[(\d+):(\d{2})(?::(\d{2}))?\]\s*(.+)$")


def watch(video: Path, work: Path, cache: Path = None):
    """[(start_seconds, "SAY: ..." / "SEE: ...")] for the whole video, or [] when off or failed.
    cache: a saved log for this link, reused while MODEL is the same, so a restart or a Reprocess doesn't pay again."""
    if not os.environ.get("DASHSCOPE_API_KEY"):
        return []
    if cache and cache.exists():
        saved = json.loads(cache.read_text(encoding="utf-8"))
        if saved.get("model") == MODEL:
            log.info("Qwen: reusing the saved log (%s)", cache.name)
            return [tuple(line) for line in saved["lines"]]
    try:
        lines = []
        for start, piece in shrink(video, work):
            lines += parse_log(ask(piece), start)
        if cache and lines:
            cache.parent.mkdir(parents=True, exist_ok=True)
            cache.write_text(json.dumps({"model": MODEL, "lines": lines}, ensure_ascii=False), encoding="utf-8")
        return lines
    except Exception as e:
        log.warning("Qwen watcher failed (%s)", e)
        return []


def shrink(video, work):
    """480p (short side), 0.5 fps, mono audio, split into pieces small enough to send. Returns [(start, path)]."""
    work.mkdir(parents=True, exist_ok=True)
    low = work / "low.mp4"
    short_480 = "scale='if(gt(iw,ih),-2,min(480,iw))':'if(gt(iw,ih),min(480,ih),-2)',fps=0.5"
    ffmpeg("-i", str(video), "-vf", short_480, "-c:v", "libx264", "-preset", "veryfast", "-crf", "30", "-g", "4",
           "-c:a", "aac", "-ac", "1", "-ar", "16000", "-b:a", "24k", str(low))
    size = low.stat().st_size
    if size <= MAX_PIECE:
        return [(0.0, low)]
    duration = float(subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(low)],
                                    capture_output=True, text=True, check=True).stdout)
    pieces = math.ceil(size / (MAX_PIECE * 0.85))  # cuts land on keyframes, so leave room
    ffmpeg("-i", str(low), "-c", "copy", "-f", "segment", "-segment_time", f"{duration / pieces:.1f}", "-reset_timestamps", "1",
           "-segment_list", str(work / "pieces.csv"), "-segment_list_type", "csv", str(work / "piece%03d.mp4"))
    out = []
    for row in (work / "pieces.csv").read_text().splitlines():
        name, start, _ = row.split(",")
        path = work / name
        if path.stat().st_size > MAX_PIECE * 10 / 7.5:  # still over the API limit: give up on Qwen for this one
            raise RuntimeError(f"{name} is {path.stat().st_size // 1_000_000} MB after shrinking")
        out.append((float(start), path))
    return out


def ffmpeg(*args):
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", *args], check=True)


def ask(piece: Path):
    """One streamed Chat Completions call with the clip; returns the model's text."""
    data = base64.b64encode(piece.read_bytes()).decode()
    body = {
        "model": MODEL,
        "messages": [{"role": "user", "content": [
            {"type": "video_url", "video_url": {"url": f"data:;base64,{data}"}},
            {"type": "text", "text": PROMPT},
        ]}],
        "modalities": ["text"],
        "reasoning_effort": "none",  # thinking is on by default and billed as output; a log needs none
        "stream": True,
        "stream_options": {"include_usage": True},
    }
    base = os.environ.get("QWEN_BASE_URL", "https://dashscope-intl.aliyuncs.com/compatible-mode/v1").rstrip("/")
    req = urllib.request.Request(
        f"{base}/chat/completions",
        data=json.dumps(body).encode(),
        headers={"Authorization": f"Bearer {os.environ['DASHSCOPE_API_KEY']}", "Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=300, context=SSL) as r:
            text, usage = read_stream(r)
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"HTTP {e.code}: {e.read().decode('utf-8', 'replace')[:300]}") from None
    if usage:
        cost = (usage.get("prompt_tokens", 0) * PRICE_IN + usage.get("completion_tokens", 0) * PRICE_OUT) / 1e6
        log.info("Qwen %s: %s in, %s out, ~$%.4f", piece.name, usage.get("prompt_tokens"), usage.get("completion_tokens"), cost)
    return text


def read_stream(lines):
    """Server-sent events -> (text, usage)."""
    text, usage = [], None
    for raw in lines:
        line = raw.decode("utf-8", "replace").strip() if isinstance(raw, bytes) else raw.strip()
        if not line.startswith("data:"):
            continue
        payload = line[5:].strip()
        if payload == "[DONE]":
            break
        chunk = json.loads(payload)
        usage = chunk.get("usage") or usage
        for choice in chunk.get("choices") or []:
            text.append((choice.get("delta") or {}).get("content") or "")
    return "".join(text), usage


def parse_log(text, offset=0.0):
    """'[mm:ss] SAY: ...' lines -> [(seconds from the video start, 'SAY: ...')]; other lines are dropped."""
    out = []
    for line in text.splitlines():
        m = LINE_RE.match(line)
        if m:
            a, b, c, rest = m.groups()
            t = int(a) * 3600 + int(b) * 60 + int(c) if c else int(a) * 60 + int(b)
            out.append((round(offset + t, 1), rest.strip()))
    return out
