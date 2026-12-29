"""Find a link's source and fetch what it holds: video, images, text, transcript."""
import io
import json
import logging
import os
import re
import ssl
import subprocess
import sysconfig
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from datetime import datetime, timezone
from html import unescape
from pathlib import Path

import certifi
import yt_dlp

log = logging.getLogger("digest")

# Each source: (code shown on the page, label, URL pattern). First match wins; WEB catches the rest.
# To add a source: add a row here, the same row in docs/app.js, and a fetch branch in fetch() if
# yt-dlp or the web fallback can't handle it.
SOURCES = [
    ("SHORTS", "YouTube Shorts", r"youtube\.com/shorts/"),
    ("YT", "YouTube", r"youtube\.com/(watch|live)|youtu\.be/"),
    ("BILI", "Bilibili", r"bilibili\.com|b23\.tv"),
    ("X", "X", r"(x|twitter)\.com/\w+/status/\d+"),
    ("XHS", "Xiaohongshu", r"xiaohongshu\.com|xhslink\.com"),
    ("WEB", "Web", r"."),
]
URL_RE = re.compile(r"https?://[^\s<>\"'，。）】]+")
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36"


def find_url(text):
    """First link in free text, e.g. a Xiaohongshu share blurb with the link in the middle."""
    m = URL_RE.search(text or "")
    return trim(m.group(0)) if m else None


def trim(url):
    """Drop punctuation of the text around a link, but not a bracket that is its own: .../wiki/Foo_(bar)"""
    url = url.rstrip(".,;!?")
    while url.endswith(")") and url.count(")") > url.count("("):
        url = url[:-1].rstrip(".,;!?")
    return url


def detect(url):
    return next(code for code, _, pat in SOURCES if re.search(pat, url, re.I))


WEB_TRACKING = re.compile(r"^(utm_\w+|fbclid|gclid|igshid|mc_cid|mc_eid|ref|ref_src|si)$", re.I)


def canonical(url):
    """One key per video or post, whatever form the link takes: time stamps, share and tracking bits, mobile hosts.
    Same rules in docs/app.js (canonical). Resolve short links (b23.tv, xhslink.com) first."""
    u = urllib.parse.urlsplit(url.strip())
    host = (u.hostname or "").removeprefix("www.").removeprefix("m.")
    q = urllib.parse.parse_qs(u.query)
    if host == "youtu.be" or host.endswith("youtube.com"):
        m = re.match(r"/(?:shorts|live|embed|v)/([\w-]{11})", u.path)
        vid = u.path.strip("/").split("/")[0] if host == "youtu.be" else m[1] if m else q.get("v", [""])[0]
        if re.fullmatch(r"[\w-]{11}", vid):
            return f"YT:{vid}"
    if host.endswith("bilibili.com"):
        m = re.search(r"/video/(BV\w{10}|av\d+)", u.path, re.I)
        if m:
            part = q.get("p", ["1"])[0]
            return f"BILI:{m[1]}" + (f":p{part}" if part not in ("", "1") else "")
    if host in ("x.com", "twitter.com", "mobile.twitter.com", "fxtwitter.com", "vxtwitter.com", "fixupx.com"):
        m = re.search(r"/status(?:es)?/(\d+)", u.path)
        if m:
            return f"X:{m[1]}"
    if host.endswith("xiaohongshu.com"):
        m = re.search(r"/(?:explore|discovery/item|item)/([0-9a-f]{24})", u.path)
        if m:
            return f"XHS:{m[1]}"
    keep = [(k, v) for k in sorted(q) for v in q[k] if not WEB_TRACKING.match(k)]
    return f"WEB:{host}{u.path.rstrip('/') or '/'}" + ("?" + urllib.parse.urlencode(keep) if keep else "")


def resolve(url):
    """Follow a short link to where it points, so its key matches the full link's."""
    if not re.search(r"//(b23\.tv|xhslink\.com)/", url):
        return url
    try:
        req = urllib.request.Request(url, headers={"User-Agent": UA})
        with urllib.request.urlopen(req, timeout=20, context=SSL) as r:
            return r.geturl()
    except OSError as e:
        log.warning("Couldn't follow %s: %s", url, e)
        return url


@dataclass
class Item:
    url: str
    source: str
    title: str = ""
    author: str = ""
    duration: float = 0
    text: str = ""  # post text or video description
    thumb: str = ""  # thumbnail URL on the platform (linked, not copied)
    posted: str = ""  # when the author posted it, ISO 8601
    avatar: str = ""  # the channel or author picture URL (linked, not copied)
    video: Path | None = None
    images: list = field(default_factory=list)  # local paths of post images
    transcript: list = field(default_factory=list)  # [(start_seconds, text)]


def title_of(url, cookies_browser=None):
    """The video or post title, for the issue; "" when it can't be read."""
    return peek(url, cookies_browser)["title"]


def peek(url, cookies_browser=None):
    """{"title", "author", "duration", "thumb"} without downloading anything; empty values for what can't be read."""
    out = {"title": "", "author": "", "duration": 0, "thumb": ""}
    try:
        code = detect(url)
        if code == "X":
            tid = re.search(r"/status/(\d+)", url).group(1)
            t = json.loads(get(f"https://api.fxtwitter.com/status/{tid}"))["tweet"]
            media = t.get("media") or {}
            first = (media.get("videos") or [{}])[0]
            return {**out, "title": (t.get("text") or "").split("\n")[0][:120], "author": t["author"]["name"],
                    "duration": first.get("duration") or 0,
                    "thumb": first.get("thumbnail_url") or ((media.get("photos") or [{}])[0].get("url") or "")}
        if code != "WEB":
            with yt_dlp.YoutubeDL(ytdlp_opts(Path("."), cookies_browser)) as ydl:
                info = ydl.extract_info(url, download=False, process=False) or {}
            return {**out, "title": info.get("title") or "", "author": info.get("uploader") or info.get("channel") or "",
                    "duration": info.get("duration") or 0, "thumb": info.get("thumbnail") or ""}
        html = get(url, limit=512_000)  # the head is enough
        title = meta(html, "og:title") or unescape((re.search(r"<title[^>]*>(.*?)</title>", html, re.S | re.I) or [None, ""])[1]).strip()
        image = meta(html, "og:image")
        return {**out, "title": title, "author": meta(html, "og:site_name"), "thumb": urllib.parse.urljoin(url, image) if image else ""}
    except Exception as e:  # the link still works as the title
        log.info("no title for %s: %s", url, e)
        return out


def fetch(url, work: Path, cookies_browser=None) -> Item:
    work.mkdir(parents=True, exist_ok=True)
    code = detect(url)
    if code == "X":
        return fetch_x(url, work, cookies_browser)
    if code == "WEB":
        return fetch_web(url, work, code)
    import sorter  # imported late: it imports this module

    try:
        return fetch_ytdlp(url, work, code, cookies_browser)
    except yt_dlp.utils.DownloadError as e:
        msg = str(e).replace("ERROR: ", "")
        # Bilibili posts and Xiaohongshu image notes have no video: read the page instead.
        if code in ("BILI", "XHS") and any(s in msg for s in ("No video formats", "Unsupported URL", "no video")):
            log.info("no video at %s; reading the page", url)
            return fetch_web(url, work, code)
        if ("403" in msg or "cookies" in msg) and code in ("BILI", "XHS"):  # the page shows a Log in button for "login"
            site = next(name for c, name, _ in SOURCES if c == code)
            used = sorter.has_login(code, login_cookies())
            msg = f"{site} {'refused it even with your saved login' if used else 'usually needs your login'} ({msg})"
        raise RuntimeError(msg) from None


def iso(ts):
    return datetime.fromtimestamp(ts, timezone.utc).isoformat(timespec="seconds") if ts else ""


def youtube_page(vid):
    """{"posted", "avatar"} from the watch page: playlist listings have neither, and yt-dlp has no channel picture."""
    try:
        html = get(f"https://www.youtube.com/watch?v={vid}")
    except OSError as e:
        log.info("no watch page for %s: %s", vid, e)
        return {}
    date = re.search(r'"uploadDate":"([^"]+)"', html)
    pic = re.search(r'"videoOwnerRenderer":\{"thumbnail":\{"thumbnails":\[\{"url":"([^"]+)"', html)
    return {"posted": date.group(1) if date else "", "avatar": json.loads(f'"{pic.group(1)}"').replace("=s48-", "=s88-") if pic else ""}  # sharp on 2x screens


def ytdlp_opts(work, cookies_browser):
    opts = {
        "outtmpl": str(work / "media.%(ext)s"),
        "format": "bv*[height<=720]+ba/b[height<=720]/b",
        "merge_output_format": "mp4",
        "noplaylist": True,
        "quiet": True,
        "no_warnings": True,
        "js_runtimes": {"node": {}},  # YouTube needs a JS runtime; Node is installed here
    }
    if os.environ.get("COOKIES_FILE"):  # cookies.txt exported from your browser
        opts["cookiefile"] = os.environ["COOKIES_FILE"]
    elif cookies_browser:  # e.g. firefox; Chrome's cookies on Windows can't be read this way
        opts["cookiesfrombrowser"] = (cookies_browser,)
    return opts


def login_cookies():
    """The cookies.txt text of the login shared with Sort, or ""."""
    import sorter  # imported late: it imports this module

    path = sorter.cookie_file()
    return Path(path).read_text(encoding="utf-8") if path else ""


def fetch_ytdlp(url, work, code, cookies_browser):
    opts = ytdlp_opts(work, cookies_browser)
    if code == "BILI":
        opts["http_chunk_size"] = 10 << 20  # some of its servers answer 403 to a request for a whole file
    if code in ("BILI", "XHS") and "cookiefile" not in opts:
        opts["cookiefile"] = io.StringIO(login_cookies() or "# Netscape HTTP Cookie File\n")  # a copy: yt-dlp writes its file back, which could undo a new login
    with yt_dlp.YoutubeDL(opts) as ydl:
        info = ydl.extract_info(url, download=True)
    if info.get("_type") == "playlist":  # multi-part posts: take the first part
        info = (info.get("entries") or [{}])[0]
    video = next(iter(sorted(work.glob("media.*"))), None)
    day = info.get("upload_date") or ""  # YYYYMMDD when there is no exact time
    page = youtube_page(info["id"]) if code in ("YT", "SHORTS") and info.get("id") else {}
    return Item(
        posted=iso(info.get("timestamp") or info.get("release_timestamp")) or (f"{day[:4]}-{day[4:6]}-{day[6:]}" if len(day) == 8 else ""),
        avatar=page.get("avatar", ""),
        url=url,
        source=code,
        title=info.get("title") or "",
        author=info.get("uploader") or info.get("channel") or "",
        duration=info.get("duration") or 0,
        text=info.get("description") or "",
        thumb=info.get("thumbnail") or "",
        video=video,
    )


SSL = ssl.create_default_context(cafile=certifi.where())  # this Python's own store lacks some roots


def get(url, binary=False, limit=-1):
    """limit: read at most this many bytes, e.g. a page's <head> for its title and preview image."""
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept-Language": "en,zh;q=0.8"})
    with urllib.request.urlopen(req, timeout=30, context=SSL) as r:
        data = r.read(limit)
    return data if binary else data.decode("utf-8", "replace")


def save(url, path):
    path.write_bytes(get(url, binary=True))
    return path


def fetch_x(url, work, cookies_browser):
    tid = re.search(r"/status/(\d+)", url).group(1)
    t = json.loads(get(f"https://api.fxtwitter.com/status/{tid}"))["tweet"]
    text = t.get("text") or ""
    if t.get("quote"):
        text += f"\n\nQuoting @{t['quote']['author']['screen_name']}: {t['quote'].get('text', '')}"
    item = Item(
        url=url,
        source="X",
        title=text.split("\n")[0][:90],
        author=f"{t['author']['name']} (@{t['author']['screen_name']})",
        text=text,
        posted=iso(t.get("created_timestamp")),
        avatar=t["author"].get("avatar_url") or "",
    )
    media = t.get("media") or {}
    for i, p in enumerate((media.get("photos") or [])[:8]):
        item.images.append(save(p["url"], work / f"img{i}.jpg"))
    videos = media.get("videos") or []
    if videos:
        item.thumb = videos[0].get("thumbnail_url") or ""
        item.duration = videos[0].get("duration") or 0
        item.video = save(videos[0]["url"], work / "media.mp4")
    return item


def meta(html, name):
    m = re.search(rf'<meta[^>]+(?:property|name)="{re.escape(name)}"[^>]+content="([^"]*)"', html, re.I) or re.search(
        rf'<meta[^>]+content="([^"]*)"[^>]+(?:property|name)="{re.escape(name)}"', html, re.I
    )
    return unescape(m.group(1)).strip() if m else ""


def fetch_web(url, work, code):
    html = get(url)
    title = meta(html, "og:title") or unescape((re.search(r"<title[^>]*>(.*?)</title>", html, re.S | re.I) or [None, ""])[1]).strip()
    item = Item(url=url, source=code, title=title, author=meta(html, "og:site_name"), posted=meta(html, "article:published_time"))
    image_urls = []
    if code == "XHS":
        # Note text and images sit in the page's embedded state JSON.
        desc = re.search(r'"desc":"(.*?)(?<!\\)"', html)
        item.text = json.loads(f'"{desc.group(1)}"') if desc else ""
        image_urls = [json.loads(f'"{u}"') for u in re.findall(r'"urlDefault":"(.*?)"', html)]
    if not item.text:
        # shortcut: crude HTML-to-text; fine for articles, poor for script-rendered pages.
        body = re.sub(r"(?is)<(script|style|noscript|svg)[^>]*>.*?</\1>", " ", html)
        body = unescape(re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", body))).strip()
        item.text = "\n".join(filter(None, [meta(html, "og:description") or meta(html, "description"), body[:20000]]))
    if not image_urls and meta(html, "og:image"):
        image_urls = [meta(html, "og:image")]
    for i, u in enumerate(dict.fromkeys(image_urls).keys()):
        if i == 9:
            break
        try:
            item.images.append(save(u if u.startswith("http") else "https:" + u, work / f"img{i}.jpg"))
        except Exception as e:  # one broken image shouldn't sink the entry
            log.info("skipped image %s: %s", u, e)
    if not (item.text or item.images):
        raise RuntimeError("Found nothing to read on that page")
    return item


# Windows looks for the GPU libraries of the nvidia-* packages on PATH only
CUDA_DIRS = [str(d) for d in Path(sysconfig.get_path("purelib"), "nvidia").glob("*/bin")]
os.environ["PATH"] = os.pathsep.join([*CUDA_DIRS, os.environ.get("PATH", "")])


def transcribe(video: Path, model_name="large-v3-turbo"):
    """Timestamped transcript from the video's audio, on the GPU when it can."""
    from faster_whisper import WhisperModel

    # loaded per video, not kept: the worker runs all day and would hold GPU memory
    try:
        whisper = WhisperModel(model_name, device="cuda", compute_type="float16")
    except Exception as e:
        log.info("GPU Whisper unavailable (%s); using CPU", e)
        whisper = WhisperModel(model_name, device="cpu", compute_type="int8")
    for attempt in (1, 2):
        try:
            segments, _ = whisper.transcribe(str(video), vad_filter=True)
            lines = [(round(s.start, 1), s.text.strip()) for s in segments if s.text.strip() and s.no_speech_prob < 0.6]
            # Music-only videos come back as "." or a stray phrase: treat that as no speech.
            return lines if sum(c.isalnum() for _, text in lines for c in text) >= 20 else []
        except Exception as e:
            if attempt == 1 and any(k in str(e).lower() for k in ("cublas", "cudnn", "cuda")):
                log.info("GPU Whisper failed (%s); using CPU, several times slower", e)  # e.g. a game holds the memory
                whisper = WhisperModel(model_name, device="cpu", compute_type="int8")
                continue
            log.info("no transcript for %s: %s", video, e)  # no audio track, or audio it can't decode
            return []
    return []


CUT_RE = re.compile(r"pts_time:([\d.]+)")


def settle(video: Path, t, look=10):
    """When to grab the picture for a moment at t: just before the next scene cut within `look` seconds, else t.
    Slides and charts often build up after they appear (a title first, the chart seconds later); the end of the shot shows them whole."""
    run = subprocess.run(
        ["ffmpeg", "-hide_banner", "-ss", str(t), "-t", str(look), "-i", str(video),
         "-vf", "scale=160:-2,select='gt(scene,0.3)',showinfo", "-an", "-f", "null", "-"],
        capture_output=True, text=True, errors="replace", check=False,
    )
    cuts = [float(c) for c in CUT_RE.findall(run.stderr) if float(c) > 1]  # the first decoded frame can count as a cut
    return t + cuts[0] - 0.5 if cuts else t


def grab_frames(video: Path, times, out: Path):
    """One 640px JPEG per time, taken once the shot has settled; returns [(t, path)] for the frames that came out."""
    out.mkdir(parents=True, exist_ok=True)
    frames = []
    for t in times:
        path = out / f"{int(t)}.jpg"
        subprocess.run(
            ["ffmpeg", "-y", "-loglevel", "error", "-ss", f"{settle(video, t):.2f}", "-i", str(video), "-frames:v", "1", "-vf", "scale=640:-2", "-q:v", "4", str(path)],
            check=False,
        )
        if path.exists():
            frames.append((int(t), path))
    return frames


def mmss(t):
    t = int(t or 0)
    return f"{t // 3600}:{t % 3600 // 60:02d}:{t % 60:02d}" if t >= 3600 else f"{t // 60:02d}:{t % 60:02d}"
