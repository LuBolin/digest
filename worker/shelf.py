"""Shelf: links kept to look at again, each shown as a thumbnail and a title. No download, no AI.

docs/data/shelf.json: {"items": [{"id", "key", "url", "title", "author", "duration", "source", "thumb", "added", "gone"?}],
                       "groups": [{"id", "name", "items": [id]}],
                       "places": {"loose" or group id: [x, y]}}  where each group's circle sits on the Shelf canvas
docs/data/shelf/<hash>.jpg: the thumbnails, 320 px wide. Copied, not linked: platform links expire, and
Bilibili's images refuse to show on other sites.
Links arrive from the pages on this PC (Shelf, Digest, Sort) and from GitHub issues labelled shelf (other devices).
Removing only marks an item gone, so Undo can bring it back. Saved under the library's lock, pushed with it.
"""
import hashlib
import json
import logging
import re
import subprocess
import tempfile
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import library
import sources

DATA = library.DOCS / "data" / "shelf.json"
THUMBS = library.DOCS / "data" / "shelf"
log = logging.getLogger("digest.shelf")
adding = {}  # url -> when: links being looked up in the background, shown on the page as "Adding…"


def read():
    return json.loads(DATA.read_text(encoding="utf-8")) if DATA.exists() else {"items": [], "groups": []}


def write(s):
    DATA.parent.mkdir(parents=True, exist_ok=True)
    DATA.write_text(json.dumps(s, ensure_ascii=False, indent=1), encoding="utf-8")
    library.schedule_push()


def state(s=None):
    return {**(s or read()), "adding": list(adding)}


def thumb_source(key, given):
    """The image to copy: YouTube's 320 px one from the id; Bilibili's resized copy; else what the link gave."""
    if key.startswith("YT:"):
        return f"https://i.ytimg.com/vi/{key[3:]}/mqdefault.jpg"
    given = re.sub(r"^(//|http://)", "https://", given or "")
    if "hdslb.com" in given and "@" not in given:
        given += "@320w_180h_1c.jpg"
    return given if given.startswith("https://") else ""


def save_thumb(url, path):
    """Download and shrink to 320 px wide (any format ffmpeg reads). False if it can't."""
    if not url:
        return False
    try:
        with tempfile.TemporaryDirectory() as tmp:
            raw = Path(tmp) / "raw"
            raw.write_bytes(sources.get(url, binary=True))
            path.parent.mkdir(parents=True, exist_ok=True)
            subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", str(raw), "-vf", "scale='min(320,iw)':-2",
                            "-frames:v", "1", "-q:v", "4", str(path)], check=True, capture_output=True)
        return True
    except Exception as e:  # no thumbnail is fine: the card shows the title alone
        log.info("No thumbnail from %s: %s", url, e)
        path.unlink(missing_ok=True)
        return False


def clean(link):
    """One link from a page, Sort or an issue: a checked URL, and text fields cut to size."""
    url = str(link.get("url", "")).strip()
    if not re.fullmatch(r"https?://\S{3,2000}", url):
        raise ValueError("Not a link")
    dur = link.get("duration")
    return {"url": url, "title": " ".join(str(link.get("title") or "").split())[:300],
            "author": " ".join(str(link.get("author") or "").split())[:120],
            "duration": int(dur) if isinstance(dur, (int, float)) and 0 < dur < 1e6 else 0,
            "thumb": str(link.get("thumb") or "")[:2000]}


def prepare(link, known):
    """Item fields and a saved thumbnail. Seconds per link (lookups, downloads), so it runs outside the lock."""
    url = sources.resolve(link["url"])
    key = sources.canonical(url)
    if key in known:  # already on the shelf: nothing to look up
        return {"key": key}
    info = link if link["title"] else {**link, **{k: v for k, v in sources.peek(url).items() if v}}
    name = f"{hashlib.sha1(key.encode()).hexdigest()[:16]}.jpg"
    has = (THUMBS / name).exists() or save_thumb(thumb_source(key, info.get("thumb")), THUMBS / name)
    return {"key": key, "url": url, "title": info.get("title") or url, "author": info.get("author") or "",
            "duration": info.get("duration") or 0, "source": sources.detect(url), "thumb": name if has else ""}


def add(links):
    """links: [{"url", "title"?, "author"?, "duration"?, "thumb"?}]. Returns {"added": [ids], "dup": [ids]}.
    A link that was removed earlier comes back with its old id and groups."""
    links = [clean(lk) for lk in links]
    known = {i["key"] for i in read()["items"] if not i.get("gone")}
    with ThreadPoolExecutor(8) as pool:
        ready = list(pool.map(lambda lk: prepare(lk, known), links))
    added, dup = [], []
    with library.EDIT_LOCK:
        s = read()
        by_key = {i["key"]: i for i in s["items"]}
        for r in ready:
            old = by_key.get(r["key"])
            if old and not old.get("gone"):
                dup.append(old["id"])
                continue
            if old:
                old.pop("gone", None)
                old["added"] = library.now()
                added.append(old["id"])
                continue
            if len(r) == 1:  # was known when the lookups started, then removed meanwhile: rare, skip
                continue
            item = {"id": max((i["id"] for i in s["items"]), default=0) + 1, **r, "added": library.now()}
            s["items"].append(item)
            by_key[item["key"]] = item
            added.append(item["id"])
        if added:
            write(s)
    log.info("Shelf: added %s%s", added, f", already there {dup}" if dup else "")
    return {"added": added, "dup": dup}


def add_now(link):
    try:
        add([link])
    except Exception:
        log.exception("Shelf: couldn't add %s", link["url"])
    finally:
        adding.pop(link["url"], None)


def ids(s, values):
    have = {i["id"] for i in s["items"]}
    return sorted({int(v) for v in values if str(v).isdigit() and int(v) in have})


def find(s, gid):
    g = next((g for g in s["groups"] if g["id"] == gid), None)
    if not g:
        raise ValueError("That group doesn't exist any more.")
    return g


def post(action, body):
    """Edits from the Shelf page; each returns the new state."""
    if action == "link":  # looking it up takes seconds: answer now, add in the background
        link = clean(body)
        key = sources.canonical(sources.resolve(link["url"]))
        old = next((i for i in read()["items"] if i["key"] == key and not i.get("gone")), None)
        if old:
            return {**state(), "dup": old["id"]}
        if link["url"] not in adding:
            adding[link["url"]] = library.now()
            threading.Thread(target=add_now, args=(link,), daemon=True).start()
        return state()
    with library.EDIT_LOCK:
        s = read()
        if action == "trash":  # on: remove from the shelf; off: Undo
            picked = set(ids(s, body.get("ids", [])))
            for i in s["items"]:
                if i["id"] in picked:
                    if body.get("on"):
                        i["gone"] = True
                    else:
                        i.pop("gone", None)
        elif action == "create":
            name = library.clean_name(body.get("name"))
            if any(g["name"].lower() == name.lower() for g in s["groups"]):
                raise ValueError(f"There's already a group called {name}.")
            gid = max((g["id"] for g in s["groups"]), default=0) + 1
            s["groups"].append({"id": gid, "name": name, "items": ids(s, body.get("items", []))})
            if "x" in body:
                place(s, gid, body)
        elif action == "rename":
            find(s, body.get("id"))["name"] = library.clean_name(body.get("name"))
        elif action == "delete":
            s["groups"] = [g for g in s["groups"] if g["id"] != body.get("id")]
            s.get("places", {}).pop(str(body.get("id")), None)
        elif action == "add":
            g = find(s, body.get("id"))
            g["items"] = sorted(set(g["items"]) | set(ids(s, body.get("items", []))))
        elif action == "remove":
            g = find(s, body.get("id"))
            drop = set(ids(s, body.get("items", [])))
            g["items"] = [i for i in g["items"] if i not in drop]
        elif action == "place":  # a group's circle dragged on the canvas
            gid = body.get("id")
            place(s, "loose" if gid == "loose" else find(s, gid)["id"], body)
        else:
            raise ValueError(f"Unknown action: {action}")
        write(s)
        return state(s)


def place(s, gid, body):
    x, y = body.get("x"), body.get("y")
    if not all(isinstance(v, (int, float)) and abs(v) < 1e6 for v in (x, y)):
        raise ValueError("Not a place on the Shelf.")
    s.setdefault("places", {})[str(gid)] = [round(x), round(y)]
