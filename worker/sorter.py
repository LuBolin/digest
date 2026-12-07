"""Playlist sorter: a page on this PC for sorting a YouTube playlist into Remove / Keep / Export / Later.

The worker serves it at http://localhost:8790. To run it alone: python worker/sorter.py
Sorting is saved as you go. Nothing changes on YouTube until you press Remove on the review screen;
the list is backed up first. Watch Later and private playlists need COOKIES_FILE or COOKIES_BROWSER.
"""
import json
import logging
import os
import re
from datetime import datetime
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import yt_dlp

PORT = 8790
PAGE = Path(__file__).parent / "sorter_page"
FILES = {"/": PAGE / "index.html", "/sorter.js": PAGE / "sorter.js", "/sorter.css": PAGE / "sorter.css",
         "/style.css": Path(__file__).resolve().parent.parent / "docs" / "style.css"}
TYPES = {".html": "text/html", ".js": "text/javascript", ".css": "text/css"}
CHOICES = {"remove", "keep", "export"}
LOGIN_HINT = "needs your YouTube login: set COOKIES_FILE (or COOKIES_BROWSER) in the settings file"
log = logging.getLogger("digest.sorter")


def ydl():
    opts = {"quiet": True, "no_warnings": True, "skip_download": True, "extract_flat": "in_playlist",
            "js_runtimes": {"node": {}}}
    if os.environ.get("COOKIES_FILE"):
        opts["cookiefile"] = os.environ["COOKIES_FILE"]
    elif os.environ.get("COOKIES_BROWSER"):
        opts["cookiesfrombrowser"] = (os.environ["COOKIES_BROWSER"],)
    return yt_dlp.YoutubeDL(opts)


def list_id(text):
    text = text.strip()
    if text.lower() in ("wl", "watch later", "watchlater"):
        return "WL"
    m = re.search(r"[?&]list=([\w-]+)", text) or re.fullmatch(r"(PL[\w-]+|WL|LL)", text)
    if not m:
        raise ValueError("Paste a YouTube playlist link, or WL for Watch Later.")
    return m[1]


def fetch_playlist(pid):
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


def remove_video(pid, video_id):
    """Remove one video, the way YouTube's own page does it (internal API, signed with your cookies)."""
    with ydl() as y:
        ie = y.get_info_extractor("YoutubeTab")
        ie.initialize()
        if not ie.is_authenticated:
            raise RuntimeError(f"Removing {LOGIN_HINT}.")
        # shortcut: yt-dlp's private _call_api signs the request; if a yt-dlp update breaks it, sign it here
        res = ie._call_api("browse/edit_playlist", {"playlistId": pid, "actions": [
            {"action": "ACTION_REMOVE_VIDEO_BY_VIDEO_ID", "removedVideoId": video_id}]}, video_id)
    if res.get("status") != "STATUS_SUCCEEDED":
        raise RuntimeError(f"YouTube didn't remove {video_id}: {json.dumps(res)[:300]}")


class Store:
    """One JSON file per playlist: its videos, your choices, and the Later queue."""

    def __init__(self, folder):
        self.dir = Path(folder) / "sorter"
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
            s = json.loads(p.read_text(encoding="utf-8"))
            out.append({"id": s["id"], "title": s["title"], "count": len(s["items"]),
                        "left": sum(1 for i in s["items"] if i["id"] not in s["choice"])})
        return out

    def load(self, text):
        fresh = fetch_playlist(list_id(text))
        old = self.get(fresh["id"]) or {"choice": {}, "later": []}
        ids = {i["id"] for i in fresh["items"]}
        fresh["choice"] = {k: v for k, v in old["choice"].items() if k in ids}  # kept videos stay sorted
        fresh["later"] = [k for k in old["later"] if k in ids]
        fresh["loaded"] = datetime.now().isoformat(timespec="seconds")
        return self.put(fresh)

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
        exported = [i for i in s["items"] if s["choice"].get(i["id"]) == "export"]
        export = None
        if exported:
            (self.dir / "exports").mkdir(exist_ok=True)
            export = self.dir / "exports" / f"{s['id']}_{stamp}.txt"
            export.write_text("".join(f"https://www.youtube.com/watch?v={i['id']}\n" for i in exported), encoding="utf-8")
        for i in exported:  # exported once: never again
            s["choice"][i["id"]] = "remove" if remove_exported else "keep"
        self.put(s)
        return {"remove": [i["id"] for i in s["items"] if s["choice"].get(i["id"]) == "remove"],
                "backup": str(backup), "export": str(export) if export else None,
                "links": [f"https://www.youtube.com/watch?v={i['id']}" for i in exported]}

    def removed(self, pid, video_id):
        s = self.get(pid)
        s["items"] = [i for i in s["items"] if i["id"] != video_id]
        s["choice"].pop(video_id, None)
        return self.put(s)


class Handler(BaseHTTPRequestHandler):
    store = None

    def log_message(self, *args):
        pass

    def send(self, code, body, ctype="application/json"):
        data = body if isinstance(body, bytes) else json.dumps(body, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", f"{ctype}; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def trusted(self):
        """Only this page may call the API: other sites you visit can reach localhost too."""
        hosts = {f"localhost:{PORT}", f"127.0.0.1:{PORT}"}
        origin = self.headers.get("Origin")
        if self.headers.get("Host") not in hosts:  # blocks DNS rebinding
            return False
        return origin in {f"http://{h}" for h in hosts} if self.command == "POST" else origin in (None, *{f"http://{h}" for h in hosts})

    def do_GET(self):
        if not self.trusted():
            return self.send(403, {"error": "forbidden"})
        url = urlparse(self.path)
        if url.path in FILES:
            f = FILES[url.path]
            return self.send(200, f.read_bytes(), TYPES[f.suffix])
        try:
            if url.path == "/api/lists":
                return self.send(200, self.store.lists())
            if url.path == "/api/list":
                s = self.store.get(parse_qs(url.query).get("id", [""])[0])
                return self.send(200, s) if s else self.send(404, {"error": "Not loaded yet."})
        except ValueError as e:
            return self.send(400, {"error": str(e)})
        self.send(404, {"error": "not found"})

    def do_POST(self):
        if not self.trusted() or self.headers.get("Content-Type") != "application/json":
            return self.send(403, {"error": "forbidden"})
        try:
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))) or b"{}")
            path = urlparse(self.path).path
            if path == "/api/load":
                return self.send(200, self.store.load(body["url"]))
            if path == "/api/save":
                return self.send(200, {"ok": bool(self.store.save(body["id"], body["choice"], body["later"]))})
            if path == "/api/apply":
                return self.send(200, self.store.apply(body["id"], bool(body.get("removeExported"))))
            if path == "/api/remove":
                remove_video(list_id(body["id"]), body["video"])
                self.store.removed(body["id"], body["video"])
                log.info("Sorter removed %s from %s", body["video"], body["id"])
                return self.send(200, {"ok": True})
            self.send(404, {"error": "not found"})
        except (ValueError, RuntimeError, KeyError) as e:
            self.send(400, {"error": str(e)})
        except Exception as e:  # yt-dlp network errors and the like: show them on the page
            log.exception("Sorter error")
            self.send(500, {"error": f"{type(e).__name__}: {e}"})


def serve(folder):
    Handler.store = Store(folder)
    try:
        server = HTTPServer(  # one request at a time: no two writes to a file at once
            ("127.0.0.1", PORT), Handler)
    except OSError as e:
        log.error("Sorter not started: port %s is busy (%s)", PORT, e)
        return
    log.info("Sorter at http://localhost:%s", PORT)
    server.serve_forever()


if __name__ == "__main__":
    import digest  # loads the settings file

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s")
    serve(digest.ENV_FILE.parent)
