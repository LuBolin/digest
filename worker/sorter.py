"""Sort: a page on this PC for sorting a YouTube or Bilibili list into Remove / Keep / Digest / Shelf / Later.

The worker serves it at http://localhost:8790/sort/. To run it alone: python worker/sorter.py
Sorting is saved as you go. Nothing leaves until you press a button on the review screen: Send to the Digest,
Send to the Shelf, or Remove (which changes the playlist);
the list is backed up first. Watch Later, private playlists and removing need your YouTube login:
the page's Log in button, or COOKIES_FILE / COOKIES_BROWSER in the settings file.
"""
import base64
import json
import logging
import os
import re
import shutil
import socket
import sqlite3
import subprocess
import tempfile
import threading
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

import yt_dlp

import bili
import library
import shelf

PORT = 8790
PAGE = Path(__file__).parent / "sorter_page"
FILES = {"/sort/": PAGE / "index.html", "/sort/sorter.js": PAGE / "sorter.js", "/sort/sorter.css": PAGE / "sorter.css",
         "/sort/style.css": Path(__file__).resolve().parent.parent / "docs" / "style.css"}
MOVED = {"/": "/sort/", "/sort": "/sort/", "/digest": "/digest/", "/shelf": "/digest/shelf/", "/shelf/": "/digest/shelf/"}
TYPES = {".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml",
         ".jpg": "image/jpeg", ".png": "image/png", ".webmanifest": "application/manifest+json"}
CHOICES = {"remove", "keep", "export", "shelf"}  # export: to the Digest
LOGIN_HINT = "needs your YouTube login: press Log in at the top"
LOGIN_URL = "https://accounts.google.com/ServiceLogin?service=youtube&continue=https://www.youtube.com/"
# source code -> (site, login page, the cookie a login leaves). The Digest page has the BILI and XHS links too (SITE_LOGIN).
LOGINS = {"YT": ("youtube.com", LOGIN_URL, "LOGIN_INFO"),
          "BILI": ("bilibili.com", "https://passport.bilibili.com/login", "SESSDATA"),
          "XHS": ("xiaohongshu.com", "https://www.xiaohongshu.com/explore", "web_session")}
BROWSERS = [r"C:\Program Files\Google\Chrome\Application\chrome.exe",
            os.path.expandvars(r"%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe"),
            r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"]
FIREFOX_DIRS = [os.path.expandvars(r"%APPDATA%\Mozilla\Firefox\Profiles"),
                os.path.expandvars(r"%LOCALAPPDATA%\Packages\Mozilla.Firefox_n80bbvh6b1yt2\LocalCache\Roaming\Mozilla\Firefox\Profiles")]
DIR = Path.home() / ".digest" / "sorter"  # set by Store
REMOVE_BATCH = 50  # videos per removal request; the page sends batches this size
login = {"state": "idle", "message": ""}
log = logging.getLogger("digest.sorter")


def cookie_file():
    """The cookies.txt to use: COOKIES_FILE, else the sorter's own copy (written by Log in, or copied from Firefox)."""
    if os.environ.get("COOKIES_FILE"):
        return os.environ["COOKIES_FILE"]
    if login_source() == "firefox":
        sync_firefox()  # a fresh copy each time: Firefox keeps renewing its login as you browse
    return str(DIR / "cookies.txt") if (DIR / "cookies.txt").exists() else None


def bili_cookies():
    path = cookie_file()
    cookies = bili.cookies_from(path) if path else {}
    if "SESSDATA" not in cookies:
        raise RuntimeError(f"This list {bili.HINT}.")
    return cookies


def ydl():
    opts = {"quiet": True, "no_warnings": True, "skip_download": True, "extract_flat": "in_playlist",
            "js_runtimes": {"node": {}}}
    path = cookie_file()
    if path:
        opts["cookiefile"] = path
    if "cookiefile" not in opts and os.environ.get("COOKIES_BROWSER"):
        opts["cookiesfrombrowser"] = (os.environ["COOKIES_BROWSER"],)
    return yt_dlp.YoutubeDL(opts)


def list_id(text):
    text = text.strip()
    if text.lower() in ("wl", "watch later", "watchlater"):
        return "WL"
    if text.lower() in ("bwl", "bilibili watch later") or re.search(r"bilibili\.com/watchlater", text):
        return bili.WATCH_LATER
    fav = re.search(r"bilibili\.com/(?:\d+/favlist\S*?[?&]fid=|medialist/detail/ml|list/ml)(\d+)", text)
    if fav:
        return f"BF{fav[1]}"
    m = re.search(r"[?&]list=([\w-]+)", text) or re.fullmatch(r"(PL[\w-]+|WL|LL|BWL|BF\d+)", text)
    if not m:
        raise ValueError("Paste a YouTube playlist or Bilibili favourites link, WL for YouTube Watch later, or BWL for Bilibili's.")
    return m[1]


def fetch_playlist(pid):
    if bili.is_bili(pid):
        cookies = bili_cookies()
        return bili.watch_later(cookies) if pid == bili.WATCH_LATER else bili.favourites(pid[2:], cookies)
    try:
        with ydl() as y:
            info = y.extract_info(f"https://www.youtube.com/playlist?list={pid}", download=False)
    except yt_dlp.utils.DownloadError as e:
        msg = str(e).replace("ERROR: ", "")
        if pid in ("WL", "LL") or "private" in msg.lower() or "sign in" in msg.lower():
            msg = f"This playlist {LOGIN_HINT}. ({msg})"
        raise RuntimeError(msg) from None
    items = [{"id": e["id"], "title": e.get("title") or e["id"], "channel": e.get("channel") or e.get("uploader") or "",
              "duration": e.get("duration")} for e in info.get("entries") or [] if e and e.get("id")]
    return {"id": pid, "title": "Watch later" if pid == "WL" else info.get("title") or pid, "items": items}


def video_url(item):
    return item.get("url") or f"https://www.youtube.com/watch?v={item['id']}"  # Bilibili items carry their own


def shelf_link(item):
    """What the Shelf needs, from the listing: no lookups. YouTube's thumbnail comes from the id."""
    return {"url": video_url(item), "title": item["title"], "author": item.get("channel", ""),
            "duration": item.get("duration") or 0, "thumb": item.get("thumb", "")}


def oembed_title(vid):
    """The uploader's own title. Playlist listings show YouTube's translation for English viewers when the uploader added one."""
    from sources import SSL
    url = f"https://www.youtube.com/oembed?format=json&url=https://www.youtube.com/watch?v={vid}"
    try:
        with urllib.request.urlopen(url, context=SSL, timeout=8) as r:
            return json.load(r).get("title") or None
    except (OSError, ValueError):  # private, deleted, or the network: keep the listing's title
        return None


def original_titles(ids, known):
    """id -> original title; looks up only ids not in known, 16 at a time."""
    missing = [i for i in ids if i not in known]
    with ThreadPoolExecutor(16) as pool:
        found = dict(zip(missing, pool.map(oembed_title, missing)))
    return {**{i: known[i] for i in ids if i in known}, **{i: t for i, t in found.items() if t}}


def remove_videos(pid, video_ids):
    """Remove videos in one request, the way YouTube's own page does it (internal API, signed with your cookies).
    One request takes many actions, so a big clean-up is a few calls instead of one per video."""
    with ydl() as y:
        ie = y.get_info_extractor("YoutubeTab")
        ie.initialize()
        if not ie.is_authenticated:
            raise RuntimeError(f"Removing {LOGIN_HINT}.")
        # shortcut: yt-dlp's private _call_api signs the request; if a yt-dlp update breaks it, sign it here
        res = ie._call_api("browse/edit_playlist", {"playlistId": pid, "actions": [
            {"action": "ACTION_REMOVE_VIDEO_BY_VIDEO_ID", "removedVideoId": v} for v in video_ids]}, pid)
    if res.get("status") != "STATUS_SUCCEEDED":
        raise RuntimeError(f"YouTube didn't remove {len(video_ids)} videos: {json.dumps(res)[:300]}")


def remove_batch(pid, video_ids):
    """(removed, failed). One request for the batch; if YouTube refuses it, one per video, so a video that is
    already gone or broken doesn't hold back the rest."""
    try:
        remove_videos(pid, video_ids)
        return video_ids, []
    except RuntimeError as e:
        if LOGIN_HINT in str(e):
            raise
        log.info("YouTube refused a batch of %d (%s); removing one at a time", len(video_ids), e)
    removed, failed = [], []
    for v in video_ids:
        try:
            remove_videos(pid, [v])
            removed.append(v)
        except RuntimeError:
            failed.append(v)
    return removed, failed


def logged_in():
    p = DIR / "cookies.txt"
    return bool(os.environ.get("COOKIES_FILE") or os.environ.get("COOKIES_BROWSER")
                or (p.exists() and "\tLOGIN_INFO\t" in p.read_text(encoding="utf-8")))


def login_source():
    p = DIR / "login.json"
    return json.loads(p.read_text(encoding="utf-8")).get("source") if p.exists() else None


def firefox_cookies():
    """Google, YouTube, Bilibili and Xiaohongshu cookies from your newest Firefox profile. Copies the write-ahead log too:
    a login you just made can sit there for minutes (yt-dlp's own reader copies only the main file)."""
    dbs = [db for d in FIREFOX_DIRS for db in Path(d).glob("*/cookies.sqlite")]
    if not dbs:
        raise RuntimeError("no Firefox profile found")
    db = max(dbs, key=lambda p: max(Path(f"{p}{x}").stat().st_mtime for x in ("", "-wal") if Path(f"{p}{x}").exists()))
    with tempfile.TemporaryDirectory() as tmp:
        for x in ("", "-wal"):
            if Path(f"{db}{x}").exists():
                shutil.copy(f"{db}{x}", Path(tmp) / f"c.sqlite{x}")
        con = sqlite3.connect(Path(tmp) / "c.sqlite")
        try:
            ms = con.execute("PRAGMA user_version").fetchone()[0] >= 16  # Firefox 142+ stores expiry in milliseconds
            rows = con.execute("SELECT host, path, isSecure, expiry, name, value FROM moz_cookies WHERE NOT INSTR(originAttributes, 'userContextId=') "
                               "AND (host LIKE '%youtube.com' OR host LIKE '%google.com' OR host LIKE '%bilibili.com' OR host LIKE '%xiaohongshu.com')").fetchall()
        finally:
            con.close()
    return [{"domain": h, "path": p, "secure": bool(sec), "expires": (e or 0) / (1000 if ms else 1), "name": n, "value": v}
            for h, p, sec, e, n, v in rows]


def sync_firefox():
    """Copy Firefox's logins to cookies.txt. True if it has one."""
    try:
        cookies = firefox_cookies()
    except (RuntimeError, OSError, sqlite3.Error) as e:
        log.warning("Couldn't read Firefox's cookies: %s", e)
        return False
    if not any(c["name"] == name and c["domain"].endswith(site) for c in cookies for site, _, name in LOGINS.values()):
        return False
    write_cookies(cookies, DIR / "cookies.txt")
    return True


def login_status(firefox):
    """In Firefox the page uses Firefox's own login; other browsers encrypt theirs, so they get a separate window."""
    if firefox and login["state"] not in ("waiting", "reading") and sync_firefox():
        (DIR / "login.json").write_text(json.dumps({"source": "firefox"}), encoding="utf-8")
    return {**login, "loggedIn": logged_in(), "source": login_source(), "firefox": firefox, "loginUrl": LOGIN_URL}


def browser_exe():
    exe = next((b for b in BROWSERS if Path(b).exists()), None)
    if not exe:
        raise RuntimeError("no Chrome or Edge found for the login window")
    return exe


def has_login(code, cookies):
    """Whether this cookies.txt text holds a login for the site."""
    site, _, name = LOGINS[code]
    return any(row.split("\t")[0].endswith(site) and f"\t{name}\t" in row for row in cookies.splitlines())


def site_login(body):
    """Log in on a failed Digest link. Firefox: the page opens the site itself, and downloads read Firefox's login from
    now on. Other browsers: a window of its own, as in Sort."""
    code = body.get("site")
    if code not in LOGINS:
        raise ValueError("No login for this site")
    if body.get("firefox"):
        (DIR / "login.json").write_text(json.dumps({"source": "firefox"}), encoding="utf-8")
    elif login["state"] not in ("waiting", "reading"):
        browser_exe()  # none installed: say so on the page
        login.update(state="waiting", message="Opening the login window…")
        threading.Thread(target=run_login, args=(code,), daemon=True).start()
    return {"ok": True}


def run_login(code="YT"):
    """Open a browser window with a profile of its own; once you close it, copy its cookies to cookies.txt.
    The profile stays, so logging in again later is usually one click."""
    profile = DIR / "browser"
    _, url, name = LOGINS[code]
    try:
        login.update(state="waiting", message="Log in in the window that opened, then close it.")
        subprocess.run([browser_exe(), f"--user-data-dir={profile}", "--no-first-run", "--no-default-browser-check",
                        "--new-window", url])
        login.update(state="reading", message="Reading your login…")
        cookies = read_cookies(profile)
        write_cookies(cookies, DIR / "cookies.txt")
        ok = any(c["name"] == name for c in cookies)
        if ok:
            (DIR / "login.json").write_text(json.dumps({"source": "window"}), encoding="utf-8")
        login.update(state="done" if ok else "error",
                     message="Logged in." if ok else "No login found. Log in, then close the window.")
        log.info("Sorter login: %s", login["message"])
    except Exception as e:
        log.exception("Sorter login failed")
        login.update(state="error", message=f"Login failed: {e}")


def read_cookies(profile):
    """Chrome encrypts its cookie store, so start the profile headless and ask it over the DevTools protocol."""
    port_file = profile / "DevToolsActivePort"
    port_file.unlink(missing_ok=True)
    proc = subprocess.Popen([browser_exe(), "--headless=new", f"--user-data-dir={profile}", "--remote-debugging-port=0",
                             "--no-first-run", "about:blank"])
    try:
        for _ in range(150):
            lines = port_file.read_text().split() if port_file.exists() else []
            if len(lines) == 2:
                break
            time.sleep(0.1)
        else:
            raise RuntimeError("the browser didn't start")
        return cdp(int(lines[0]), lines[1], "Storage.getCookies")["result"]["cookies"]
    finally:
        proc.kill()
        proc.wait()


def cdp(port, path, method):
    """One DevTools call over a bare WebSocket (stdlib only): send a masked text frame, read until our reply."""
    with socket.create_connection(("127.0.0.1", port), timeout=15) as s:
        key = base64.b64encode(os.urandom(16)).decode()
        s.sendall(f"GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                  f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n".encode())
        f = s.makefile("rb")
        if b" 101 " not in f.readline():
            raise RuntimeError("the browser refused the DevTools connection")
        while f.readline() not in (b"\r\n", b""):
            pass
        payload, mask = json.dumps({"id": 1, "method": method}).encode(), os.urandom(4)
        s.sendall(bytes([0x81, 0x80 | len(payload)]) + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(payload)))
        msg = b""
        while True:
            head = f.read(2)
            if len(head) < 2:
                raise RuntimeError("the browser closed the DevTools connection")
            n = head[1] & 0x7F
            n = int.from_bytes(f.read({126: 2, 127: 8}[n]), "big") if n >= 126 else n
            msg += f.read(n)
            if head[0] & 0x80:  # last frame of the message
                reply, msg = json.loads(msg), b""
                if reply.get("id") == 1:
                    return reply


def write_cookies(cookies, path):
    rows = ["# Netscape HTTP Cookie File"]
    for c in cookies:
        d = c["domain"]
        rows.append("\t".join([d, "TRUE" if d.startswith(".") else "FALSE", c["path"], "TRUE" if c["secure"] else "FALSE",
                               str(max(0, int(c["expires"]))), c["name"], c["value"]]))
    path.write_text("\n".join(rows) + "\n", encoding="utf-8")


class Store:
    """One JSON file per playlist: its videos, your choices, and the Later queue."""

    def __init__(self, folder):
        global DIR
        self.dir = DIR = Path(folder) / "sorter"
        self.dir.mkdir(parents=True, exist_ok=True)

    def path(self, pid):
        return self.dir / f"{list_id(pid)}.json"

    def get(self, pid):
        p = self.path(pid)
        return json.loads(p.read_text(encoding="utf-8")) if p.exists() else None

    def put(self, state):
        self.path(state["id"]).write_text(json.dumps(state, ensure_ascii=False, indent=1), encoding="utf-8")
        return state

    def lists(self):
        out = []
        for p in sorted(self.dir.glob("*.json"), key=lambda p: -p.stat().st_mtime):
            if p.name == "login.json":
                continue
            s = json.loads(p.read_text(encoding="utf-8"))
            out.append({"id": s["id"], "title": s["title"], "count": len(s["items"]),
                        "left": sum(1 for i in s["items"] if i["id"] not in s["choice"]),
                        "pending": sum(1 for c in s["choice"].values() if c != "keep")})  # sorted, still to send or remove
        return out

    def load(self, text):
        fresh = fetch_playlist(list_id(text))
        old = self.get(fresh["id"]) or {"choice": {}, "later": []}
        ids = {i["id"] for i in fresh["items"]}
        fresh["choice"] = {k: v for k, v in old["choice"].items() if k in ids}  # kept videos stay sorted
        fresh["later"] = [k for k in old["later"] if k in ids]
        fresh["sent"] = [k for k in old.get("sent", []) if k in ids]
        # YouTube listings show translated titles; Bilibili's are the originals already
        fresh["titles"] = {} if bili.is_bili(fresh["id"]) else original_titles([i["id"] for i in fresh["items"]], old.get("titles", {}))  # saved: later loads look up new videos only
        for i in fresh["items"]:
            i["title"] = fresh["titles"].get(i["id"], i["title"])
        fresh["meta"] = {k: v for k, v in old.get("meta", {}).items() if k in ids}
        fresh["loaded"] = datetime.now().isoformat(timespec="seconds")
        return self.put(fresh)

    def meta(self, pid, vid):
        """{"posted", "avatar"} for one video, looked up when its card shows and saved with the list."""
        from sources import youtube_page
        s = self.get(pid)
        if not s or vid not in {i["id"] for i in s["items"]}:
            raise ValueError("Not in this list.")
        if vid not in s.setdefault("meta", {}):
            found = youtube_page(vid)
            if not found:  # offline or gone: try again next time
                return {}
            s["meta"][vid] = found
            self.put(s)
        return s["meta"][vid]

    def save(self, pid, choice, later):
        s = self.get(pid)
        ids = {i["id"] for i in s["items"]}
        s["choice"] = {k: v for k, v in choice.items() if k in ids and v in CHOICES}
        s["later"] = [k for k in later if k in ids]
        return self.put(s)

    def apply(self, pid, remove_exported):
        """Back up the list, write the export file, and return the videos to remove."""
        s = self.get(pid)
        stamp = datetime.now().strftime("%Y-%m-%d_%H%M%S")
        (self.dir / "backups").mkdir(exist_ok=True)
        backup = self.dir / "backups" / f"{s['id']}_{stamp}.json"
        backup.write_text(json.dumps(s, ensure_ascii=False, indent=1), encoding="utf-8")
        exported = [{**i, "url": video_url(i)} for i in s["items"] if s["choice"].get(i["id"]) == "export"]
        export = None
        if exported:
            (self.dir / "exports").mkdir(exist_ok=True)
            export = self.dir / "exports" / f"{s['id']}_{stamp}.txt"
            export.write_text("".join(f"{i['url']}\n" for i in exported), encoding="utf-8")
            export.with_suffix(".json").write_text(json.dumps(exported, ensure_ascii=False, indent=1), encoding="utf-8")
        # Exported videos keep their choice until each reaches the Digest (sent()), so a stop midway loses none.
        return {"remove": [i["id"] for i in s["items"] if s["choice"].get(i["id"]) == "remove"],
                "backup": str(backup), "export": str(export) if export else None,
                "items": exported}

    def sent(self, pid, video_id, remove, choice="export"):
        """One video is in the Digest queue or on the Shelf: never sent again; marked Remove if asked."""
        s = self.get(pid)
        if s["choice"].get(video_id) == choice:
            s["choice"][video_id] = "remove" if remove else "keep"
            s["sent"] = [*s.get("sent", []), video_id]
            self.put(s)

    def removed(self, pid, video_ids):
        s = self.get(pid)
        gone = set(video_ids)
        s["items"] = [i for i in s["items"] if i["id"] not in gone]
        s["sent"] = [v for v in s.get("sent", []) if v not in gone]
        for v in gone:
            s["choice"].pop(v, None)
        return self.put(s)


TURN = threading.Lock()


def in_turn(answer):
    """One request at a time: no two writes to a file at once. Except a preview, which waits for another site and only reads."""
    def run(self):
        if urlparse(self.path).path == "/api/shelf/page":
            return answer(self)
        with TURN:
            return answer(self)
    return run


class Handler(BaseHTTPRequestHandler):
    store = None
    actions = {}  # worker jobs the page can start: name -> fn(body)

    def log_message(self, *args):
        pass

    def send(self, code, body, ctype="application/json"):
        data = body if isinstance(body, bytes) else json.dumps(body, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", f"{ctype}; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        if self.site():
            self.send_header("Access-Control-Allow-Origin", self.site())
            self.send_header("Vary", "Origin")
        self.end_headers()
        self.wfile.write(data)

    def site(self):
        """The Digest page's origin when it is the caller, for the library API only."""
        repo = os.environ.get("DIGEST_REPO", "LuBolin/digest")
        origin = self.headers.get("Origin")
        ok = origin == f"https://{repo.split('/')[0].lower()}.github.io" and urlparse(self.path).path.startswith(("/api/lib", "/api/shelf"))
        return origin if ok else None

    def trusted(self):
        """Only this page, and the Digest page for /api/lib, may call the API: other sites you visit can reach localhost too."""
        hosts = {f"localhost:{PORT}", f"127.0.0.1:{PORT}"}
        origin = self.headers.get("Origin")
        if self.headers.get("Host") not in hosts:  # blocks DNS rebinding
            return False
        if self.site():
            return True
        if self.headers.get("Sec-Fetch-Site") == "cross-site" and self.path.startswith("/api/"):  # an <img> on another site sends no Origin
            return False
        return origin in {f"http://{h}" for h in hosts} if self.command == "POST" else origin in (None, *{f"http://{h}" for h in hosts})

    def do_OPTIONS(self):  # the Digest page asks first: JSON posts and localhost from a public site need consent
        if not (self.trusted() and self.site()):
            return self.send(403, {"error": "forbidden"})
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", self.site())
        self.send_header("Access-Control-Allow-Methods", "GET, POST")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Access-Control-Max-Age", "600")
        self.send_header("Vary", "Origin")
        self.end_headers()

    @in_turn
    def do_GET(self):
        if not self.trusted():
            return self.send(403, {"error": "forbidden"})
        url = urlparse(self.path)
        if url.path in MOVED:
            self.send_response(301)
            self.send_header("Location", MOVED[url.path])
            return self.end_headers()
        if url.path.startswith("/digest/"):  # the Digest page from this PC's copy: edits work in any browser, no waiting for Pages
            docs = library.DOCS.resolve()
            rel = unquote(url.path.removeprefix("/digest/"))
            f = (docs / (rel + "index.html" if rel.endswith("/") or not rel else rel)).resolve()
            if docs in f.parents and f.is_dir():  # /digest/shelf: relative links need the slash
                self.send_response(301)
                self.send_header("Location", url.path + "/")
                return self.end_headers()
            if docs in f.parents and f.is_file() and f.suffix in TYPES:
                return self.send(200, f.read_bytes(), TYPES[f.suffix])
            return self.send(404, {"error": "not found"})
        if url.path in FILES:
            f = FILES[url.path]
            return self.send(200, f.read_bytes(), TYPES[f.suffix])
        try:
            if url.path == "/api/lib":
                return self.send(200, library.state())
            if url.path == "/api/shelf":
                return self.send(200, shelf.state())
            if url.path == "/api/shelf/job":
                return self.send(200, library.jobs.get("assign", {}))
            if url.path == "/api/shelf/page":
                return self.send(200, shelf.page(int(parse_qs(url.query).get("id", ["0"])[0])))
            if url.path.startswith("/api/shelf/pics/"):
                name = url.path.removeprefix("/api/shelf/pics/")
                f = shelf.DIR / "pics" / name
                return self.send(200, f.read_bytes(), "image/jpeg") if shelf.PIC.fullmatch(name) and f.exists() else self.send(404, {"error": "not found"})
            if url.path == "/api/lib/status":
                return self.send(200, self.status())
            if url.path == "/api/lib/group":
                d = library.group_digest(int(parse_qs(url.query).get("id", ["0"])[0]))
                return self.send(200, d) if d else self.send(404, {"error": "No digest yet."})
            if url.path == "/api/login":
                return self.send(200, login_status("Firefox/" in self.headers.get("User-Agent", "")))
            if url.path == "/api/lists":
                return self.send(200, self.store.lists())
            if url.path == "/api/meta":
                q = parse_qs(url.query)
                return self.send(200, self.store.meta(q.get("id", [""])[0], q.get("v", [""])[0]))
            if url.path == "/api/list":
                s = self.store.get(parse_qs(url.query).get("id", [""])[0])
                return self.send(200, s) if s else self.send(404, {"error": "Not loaded yet."})
        except ValueError as e:
            return self.send(400, {"error": str(e)})
        self.send(404, {"error": "not found"})

    @in_turn
    def do_POST(self):
        if not self.trusted() or self.headers.get("Content-Type") != "application/json":
            return self.send(403, {"error": "forbidden"})
        try:
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))) or b"{}")
            path = urlparse(self.path).path
            if path.removeprefix("/api/lib/") in self.actions:
                return self.send(200, self.actions[path.removeprefix("/api/lib/")](body))
            if path.startswith("/api/lib/"):
                return self.send(200, library.post(path.removeprefix("/api/lib/"), body))
            if path.startswith("/api/shelf/"):
                return self.send(200, shelf.post(path.removeprefix("/api/shelf/"), body))
            if path == "/api/login":
                if login["state"] not in ("waiting", "reading"):
                    threading.Thread(target=run_login, daemon=True).start()
                    login.update(state="waiting", message="Opening the login window…")
                return self.send(200, login_status(False))
            if path == "/api/load":
                return self.send(200, self.store.load(body["url"]))
            if path == "/api/save":
                return self.send(200, {"ok": bool(self.store.save(body["id"], body["choice"], body["later"]))})
            if path == "/api/apply":
                return self.send(200, self.store.apply(body["id"], bool(body.get("removeExported"))))
            if path == "/api/send":  # one exported video into the Digest queue, titled with its original title
                s = self.store.get(body["id"])
                item = next((i for i in s["items"] if i["id"] == body["video"] and s["choice"].get(i["id"]) == "export"), None)
                if not item or "link" not in self.actions:
                    raise ValueError("Not marked for the Digest, or the worker isn't running.")
                res = self.actions["link"]({"url": video_url(item), "title": item["title"]})
                self.store.sent(body["id"], item["id"], bool(body.get("removeExported")))
                return self.send(200, res)
            if path == "/api/send-shelf":  # every video marked Shelf, in one go: the listing has all the Shelf needs
                s = self.store.get(body["id"])
                items = [i for i in s["items"] if s["choice"].get(i["id"]) == "shelf"]
                res = shelf.add([shelf_link(i) for i in items])
                for i in items:
                    self.store.sent(body["id"], i["id"], bool(body.get("removeSent")), "shelf")
                return self.send(200, {**res, "sent": len(items)})
            if path == "/api/remove":
                videos = [str(v) for v in body["videos"]][:REMOVE_BATCH]
                pid = list_id(body["id"])
                if bili.is_bili(pid):
                    byid = {i["id"]: i for i in self.store.get(pid)["items"]}
                    removed, failed = bili.remove(pid, [byid[v] for v in videos if v in byid], bili_cookies())
                else:
                    removed, failed = remove_batch(pid, videos)
                self.store.removed(body["id"], removed)  # failed ones stay marked Remove for the next Apply
                log.info("Sorter removed %d from %s%s", len(removed), body["id"], f", {len(failed)} failed: {failed}" if failed else "")
                return self.send(200, {"removed": removed, "failed": failed})
            self.send(404, {"error": "not found"})
        except (ValueError, RuntimeError, KeyError) as e:
            self.send(400, {"error": str(e)})
        except Exception as e:  # yt-dlp network errors and the like: show them on the page
            log.exception("Sorter error")
            self.send(500, {"error": f"{type(e).__name__}: {e}"})


def serve(folder, status=lambda: {}, actions=None):
    """status: what the worker is doing, shown on the Digest page; actions: name -> fn(body) for /api/lib/<name>. The worker passes both."""
    Handler.store = Store(folder)
    Handler.status = staticmethod(status)
    Handler.actions = actions or {}
    try:
        server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    except OSError as e:
        log.error("Sorter not started: port %s is busy (%s)", PORT, e)
        return
    log.info("Sorter at http://localhost:%s", PORT)
    threading.Thread(target=library.push, daemon=True).start()  # library changes left from before a shutdown
    server.serve_forever()


if __name__ == "__main__":
    import digest  # loads the settings file

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s")
    serve(digest.ENV_FILE.parent)
