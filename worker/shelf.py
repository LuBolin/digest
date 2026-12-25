"""Shelf: things kept to look at again: links (a thumbnail and a title), searches, text and pictures. No AI.

Private: it lives in its own private repo, <owner>/shelf-data, cloned to ~/.digest/shelf. The page is public but
empty; it reads the data from the worker on this PC, or from GitHub with the token saved on that device.

shelf.json: {"items": [{"id", "key", "url", "title", "author", "duration", "source", "thumb", "added", "image"?, "look"?, "gone"?}],
             "groups": [{"id", "name", "items": [id]}],
             "places": {"loose" or group id: [x, y]}}  where each group's circle sits on the Shelf canvas
  source: a site's code (sources.py), or SEARCH (title: the words), TEXT (title: the text), IMG (image: the big copy).
  look: still to be looked up; holds the thumbnail the link came with, if any.
pics/<hash>.jpg: thumbnails, 320 px wide. Copied, not linked: platform links expire, and Bilibili's refuse to show elsewhere.
Things arrive from the pages on this PC (Shelf, Digest, Sort) and from issues in shelf-data (other devices). They are saved
at once and looked up afterwards, so a restart loses nothing. Removing marks an item gone: it is in the page's Bin, still in
its groups, until it is put back or the Bin is cleared. The repo's history keeps what was cleared.
"""
import base64
import hashlib
import html
import http.client
import json
import logging
import os
import re
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import library
import sources

DIR = Path.home() / ".digest" / "shelf"
PIC = re.compile(r"[0-9a-f]{16}(-full)?\.jpg")
SEARCH = re.compile(r"https?://(www\.|m\.|cn\.)?(google\.[a-z.]+/search|bing\.com/(images/)?search|duckduckgo\.com/|baidu\.com/s)\?", re.I)
IMAGE = re.compile(r"https?://([^?#]+\.(jpe?g|png|gif|webp|avif)([?#]|$)|encrypted-tbn\d\.gstatic\.com/)", re.I)  # a link to a picture itself
SEARCHED = re.compile(r"(.+) [-–] Google (Search|搜索|搜尋)")  # a search tab's title
LOOKING = threading.Lock()  # one round of lookups at a time
PAUSE = 1  # seconds between pages of one site: a pile often has dozens, and sites refuse (429) when asked for them all at once
log = logging.getLogger("digest.shelf")


def repo():
    return os.environ.get("DIGEST_REPO", "LuBolin/digest").split("/")[0] + "/shelf-data"


def setup():
    """The clone, made once. Raises if GitHub can't be reached; the caller tries again."""
    if not (DIR / ".git").exists():
        subprocess.run(["gh", "repo", "clone", repo(), str(DIR)], capture_output=True, text=True, check=True)


def push():
    """Commit what changed and push, with anything an earlier try left behind."""
    with library.GIT_LOCK:
        try:
            library.git("add", "-A", at=DIR)
            if library.git("diff", "--cached", "--quiet", check=False, at=DIR).returncode:
                library.git("commit", "-m", "shelf", at=DIR)
            library.git("pull", "--rebase", "--autostash", at=DIR)
            library.git("push", at=DIR)
            log.info("Shelf pushed")
        except subprocess.CalledProcessError as e:
            log.error("Shelf push failed (tries again on the next change): %s", (e.stderr or e.stdout or "").strip()[:300])


def read():
    path = DIR / "shelf.json"
    return json.loads(path.read_text(encoding="utf-8")) if path.exists() else {"items": [], "groups": []}


def write(s):
    if not (DIR / ".git").exists():  # a folder made by hand here would stop the clone, and never be pushed
        raise RuntimeError("The Shelf's private repo isn't on this PC yet. Is GitHub reachable?")
    (DIR / "shelf.json").write_text(json.dumps(s, ensure_ascii=False, indent=1), encoding="utf-8")
    library.schedule_push(push)


def state():
    with library.EDIT_LOCK:  # lookups write from their own threads
        return read()


# --- What goes in ---

def clean(link):
    """One thing from a page, Sort or an issue: text, or a checked URL with text fields cut to size."""
    if link.get("text"):
        return {"text": str(link["text"]).strip()[:50000]}
    url = str(link.get("url", "")).strip()
    if not re.fullmatch(r"https?://\S{3,8000}", url):
        raise ValueError("Not a link")
    dur = link.get("duration")
    return {"url": url, "title": " ".join(str(link.get("title") or "").split())[:300],
            "author": " ".join(str(link.get("author") or "").split())[:120],
            "duration": int(dur) if isinstance(dur, (int, float)) and 0 < dur < 1e6 else 0,
            "thumb": str(link.get("thumb") or "")[:2000]}


def search(url):
    """(short link, words) of a web search. Search pages have no title or picture worth a lookup, and carry long tracking bits."""
    u = urllib.parse.urlsplit(url)
    q = dict(urllib.parse.parse_qsl(u.query))
    words = q.get("q") or q.get("wd") or q.get("word") if SEARCH.match(url) else ""
    if not words:
        return None
    keep = {k: v for k, v in q.items() if k in ("q", "wd", "word", "tbm", "udm", "ia", "iax")}  # tbm, udm, ia: images, videos…
    return f"{u.scheme}://{u.netloc}{u.path}?{urllib.parse.urlencode(keep)}", " ".join(words.split())[:300]


def sha(data):
    return hashlib.sha1(data).hexdigest()


def item_of(link):
    blank = {"url": "", "title": "", "author": "", "duration": 0, "thumb": ""}
    if "text" in link:
        return {**blank, "key": f"TEXT:{sha(link['text'].encode())}", "title": link["text"], "source": "TEXT"}
    if found := search(link["url"]):
        return {**blank, "key": sources.canonical(found[0]), "url": found[0], "title": found[1], "source": "SEARCH"}
    return {**link, "key": sources.canonical(link["url"]), "source": sources.detect(link["url"]), "thumb": "", "look": link["thumb"]}


def insert(new):
    """Item dicts onto the Shelf. Returns {"added": [ids], "dup": [ids]}. One removed earlier comes back with its id and groups."""
    added, dup = [], []
    with library.EDIT_LOCK:
        s = read()
        by_key = {i["key"]: i for i in sorted(s["items"], key=lambda i: not i.get("gone"))}  # a live one wins
        for item in new:
            old = by_key.get(item["key"])
            if old and not old.get("gone"):
                dup.append(old["id"])
                continue
            if old:
                old.pop("gone")
                old["added"] = library.now()
            else:
                old = {"id": max((i["id"] for i in s["items"]), default=0) + 1, **item, "added": library.now()}
                s["items"].append(old)
                by_key[item["key"]] = old
            added.append(old["id"])
        if added:
            write(s)
    log.info("Shelf: added %d, %d already there", len(added), len(dup))
    return {"added": added, "dup": dup}


def add(links):
    """links: [{"url", "title"?, "author"?, "duration"?, "thumb"?} or {"text"}]. Saved now, looked up in the background."""
    res = insert([item_of(clean(lk)) for lk in links])
    if res["added"]:
        look_soon()
    return res


def add_pile(links):
    """add(), but a broken link in the pile doesn't stop the rest."""
    good, bad = [], 0
    for lk in links:
        try:
            good.append(clean(lk))
        except ValueError:
            bad += 1
    return {**add(good), "bad": bad}


def parse(text):
    """A pasted pile, e.g. a phone's open tabs, as links and texts for add(). Understands one link per line, and titles on the
    line above, before the link, or as [title](link). A line that is no link's title is a text of its own; a paste with
    no link at all is one text, unless it is a list of tab titles: those become one thing each, searches as searches."""
    if not sources.find_url(text) and not any(SEARCHED.fullmatch(line.strip()) for line in text.splitlines()):
        return [{"text": text.strip()}] if text.strip() else []
    text = re.sub(r"[,;|]+(?=https?://)", " ", text)  # links joined with no space; a link inside a link follows / or =
    out, above = [], ""  # above: the line before, a title if a link comes next
    for line in [*text.splitlines(), ""]:
        found = list(sources.URL_RE.finditer(line))
        title = ""
        if not found or len(found) == 1:
            title = re.sub(r"^\s*([-*•]|\d{1,4}[.)])(\s+|$)", "", line[:found[0].start()] if found else line).strip()
        if len(found) == 1:
            named = re.fullmatch(r"\[(.*)\]\(", title)
            title = named[1] if named else re.sub(r"\s*[(<|:–—-]$", "", title)
            if line[found[0].end():].strip(" )>."):  # words after the link too: an app's share text, not a title
                title = ""
        if above and (len(found) != 1 or title):
            words = SEARCHED.fullmatch(above)
            out.append({"url": "https://www.google.com/search?" + urllib.parse.urlencode({"q": words[1]})} if words else {"text": above})
            above = ""
        out += [{"url": sources.trim(m[0]), "title": title or above} for m in found]
        above = "" if found else title
    return out


def add_image(data, name=""):
    """A picture pasted or dropped on the page (base64): a copy up to 1600 px and a thumbnail."""
    raw = base64.b64decode(data, validate=True)
    h = sha(raw)[:16]
    pics = DIR / "pics"
    if not (save_jpg(raw, pics / f"{h}-full.jpg", 1600) and save_jpg(raw, pics / f"{h}.jpg", 320)):
        raise ValueError("That isn't a picture the Shelf can read.")
    return insert([{"key": f"IMG:{h}", "url": "", "title": " ".join(str(name).split())[:300], "author": "", "duration": 0,
                    "source": "IMG", "thumb": f"{h}.jpg", "image": f"{h}-full.jpg"}])


# --- Lookups: title and thumbnail, seconds per link, so in the background ---

def thumb_source(key, given):
    """The image to copy: YouTube's 320 px one from the id; Bilibili's resized copy; else what the link gave."""
    if key.startswith("YT:"):
        return f"https://i.ytimg.com/vi/{key[3:]}/mqdefault.jpg"
    given = re.sub(r"^(//|http://)", "https://", given or "")
    if "hdslb.com" in given and "@" not in given:
        given += "@320w_180h_1c.jpg"
    return given if given.startswith("https://") else ""


def save_jpg(raw, path, width):
    """Any format ffmpeg reads, shrunk to at most width. False if it can't."""
    try:
        with tempfile.TemporaryDirectory() as tmp:
            src = Path(tmp) / "raw"
            src.write_bytes(raw)
            path.parent.mkdir(parents=True, exist_ok=True)
            subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", str(src), "-vf", f"scale='min({width},iw)':-2",
                            "-frames:v", "1", "-q:v", "4", str(path)], check=True, capture_output=True)
        return path.exists()
    except Exception as e:
        log.info("Not a picture: %s", e)
        path.unlink(missing_ok=True)
        return False


def save_thumb(url, path):
    try:
        return bool(url) and save_jpg(sources.get(url, binary=True, limit=20_000_000), path, 320)
    except Exception as e:  # no thumbnail is fine: the bubble shows the site's name
        log.info("No thumbnail from %s: %s", url, e)
        return False


def look_up(item):
    found = {}
    try:
        url = sources.resolve(item["url"])
        key = sources.canonical(url)
        thumb = thumb_source(key, item["look"] or (url if IMAGE.match(url) else ""))
        info = {}
        if not thumb or not (item["title"] or IMAGE.match(url)):
            info = sources.peek(url)
            time.sleep(PAUSE)
        thumb = thumb or thumb_source(key, info.get("thumb"))
        name = f"{sha(key.encode())[:16]}.jpg"
        has = (DIR / "pics" / name).exists() or save_thumb(thumb, DIR / "pics" / name)
        found = {"key": key, "url": url, "source": sources.detect(url), "thumb": name if has else "",
                 **{k: item[k] or info.get(k) or item[k] for k in ("title", "author", "duration")}}
    except Exception:  # the link still works as the title
        log.exception("Shelf: couldn't look up %s", item["url"])
    with library.EDIT_LOCK:
        s = read()
        mine = next((i for i in s["items"] if i["id"] == item["id"] and i["key"] == item["key"]), None)
        if not mine:  # removed and cleared from the Bin meanwhile
            return
        mine.pop("look", None)
        if found and mine["title"] != item["title"]:  # reworded on the page meanwhile
            found["title"] = mine["title"]
        twin = next((i for i in s["items"] if i["key"] == found.get("key") and i is not mine and not i.get("gone")), None)
        if twin:  # a short link that led to something already here
            s["items"].remove(mine)
            for g in s["groups"]:
                if mine["id"] in g["items"]:
                    g["items"] = sorted({twin["id"], *g["items"]} - {mine["id"]})
        else:
            mine.update(found)
        write(s)


def look():
    """Sites side by side, each site's links one after the other."""
    with LOOKING, ThreadPoolExecutor(8) as pool:
        sites = {}
        for i in state()["items"]:
            if "look" in i and not i.get("gone"):
                sites.setdefault(urllib.parse.urlsplit(i["url"]).hostname, []).append(i)
        list(pool.map(lambda items: [look_up(i) for i in items], sites.values()))


def look_soon():
    threading.Thread(target=look, daemon=True).start()


# --- The preview beside the space ---

def refuses(headers):
    """Whether a site forbids showing its page inside another site's."""
    rules = [d.split()[1:] for h in headers.get_all("Content-Security-Policy") or [] for part in h.split(",") for d in part.split(";")
             if d.split()[:1] == ["frame-ancestors"]]
    if rules:  # browsers then ignore X-Frame-Options
        return any(not {"*", "http:", "https:"} & set(r) for r in rules)
    return bool(re.search("deny|sameorigin", headers.get("X-Frame-Options") or "", re.I))


def page(item_id):
    """{} if the browser can show the item's page itself ("unsure": the site turned this program away). If the site refuses: {"html": a copy of the page}, "" if there is none.
    Can take seconds, so it runs outside the server's turn: read only."""
    i = next((i for i in state()["items"] if i["id"] == item_id), None)
    if not i or not i["url"].startswith(("http://", "https://")):
        raise ValueError("Nothing to preview.")
    try:
        req = urllib.request.Request(i["url"], headers={"User-Agent": sources.UA, "Accept-Language": "en,zh;q=0.8"})
        with urllib.request.urlopen(req, timeout=12, context=sources.SSL) as r:
            if not refuses(r.headers):
                return {}
            url, raw = r.geturl(), r.read(5_000_000) if r.headers.get_content_type() == "text/html" else b""
            text = raw.decode(r.headers.get_content_charset() or "utf-8", "replace")
    except urllib.error.HTTPError as e:  # often only this program is turned away, not a browser
        return {"html": ""} if refuses(e.headers) else {"unsure": True}
    except (OSError, http.client.HTTPException, LookupError) as e:
        log.info("No preview of %s: %s", i["url"], e)
        return {}
    # Its pictures and styles load from the site; links open in a tab. No scripts run in it, and WeChat's show the text and pictures
    base = (f'<base href="{html.escape(url)}" target="_blank"><meta name="referrer" content="no-referrer">'
            "<style>#js_content{visibility:visible!important;opacity:1!important}</style>")
    text = text.replace(" data-src=", " src=")
    head = re.search(r"<head(\s[^>]*)?>", text, re.I)
    at = head.end() if head else 0
    return {"html": text and text[:at] + base + text[at:]}


# --- Auto-sort ---

def assign():
    """Where the AI would put what is in no group yet: {"placed": [[item id, group]], "new": [{"id": "new1", "name"}]}, group being
    a group's id or that of a new one, as text. Nothing is saved: the page shows it to confirm."""
    import summarize  # late: pulls in the AI CLIs only when a job runs

    s = state()
    known = {i["id"]: i for i in s["items"] if not i.get("gone") and (i["title"] or i["url"])}  # a picture with no title says nothing
    grouped = {n for g in s["groups"] for n in g["items"]}
    loose = [i for n, i in known.items() if n not in grouped]
    if not loose:
        raise RuntimeError("Nothing left to sort.")

    def line(i):
        words = " ".join((i["title"] or i["url"]).split())[:200]
        site = urllib.parse.urlsplit(i["url"]).hostname if i["url"] and i["source"] != "SEARCH" else i["source"].lower()
        return f"{words} ({site})"
    groups = "\n".join(f"Group {g['id']}: {g['name']}\n" + "\n".join(f"  - {line(known[n])}" for n in g["items"][-40:] if n in known) for g in s["groups"])
    found = summarize.assign_items(groups, "\n".join(f"#{i['id']}: {line(i)}" for i in loose), os.environ.get("DIGEST_MODEL", ""))
    asked, real = {i["id"] for i in loose}, {g["id"] for g in s["groups"]}
    picks, new = {p.item: str(p.group) for p in found.placements if p.item in asked and p.group in real}, []
    named = {g["name"].lower(): str(g["id"]) for g in s["groups"]}
    for g in found.new_groups:
        items = [n for n in dict.fromkeys(g.items) if n in asked and n not in picks]
        name = " ".join(g.name.split())[:40]
        if not name or len(items) < 2:
            continue
        if name.lower() not in named:  # else it is one of the reader's own after all
            named[name.lower()] = f"new{len(new) + 1}"
            new.append({"id": named[name.lower()], "name": name})
        picks.update(dict.fromkeys(items, named[name.lower()]))
    log.info("Auto-sort: placed %d of %d, %d new groups", len(picks), len(loose), len(new))
    return {"placed": [[n, g] for n, g in picks.items()], "new": new}


# --- Edits from the Shelf page; each returns the new state ---

def ids(s, values):
    have = {i["id"] for i in s["items"]}
    return sorted({int(v) for v in values if str(v).isdigit() and int(v) in have})


def find(s, gid):
    g = next((g for g in s["groups"] if str(g["id"]) == str(gid)), None)
    if not g:
        raise ValueError("That group doesn't exist any more.")
    return g


def post(action, body):
    if action == "link":
        res = add([body])
        return {**state(), **({"dup": res["dup"][0]} if res["dup"] else {})}
    if action == "paste":
        res = add_pile(parse(str(body.get("text", ""))))
        return {**state(), "result": res}
    if action == "image":
        res = add_image(str(body.get("data", "")), body.get("name") or "")
        return {**state(), "result": {**res, "bad": 0}}
    if action == "assign":
        library.start("assign", assign)  # the page polls /api/shelf/job
        return library.jobs["assign"]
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
        elif action == "retitle":
            retitle(s, body.get("id"), str(body.get("title") or ""))
        elif action == "clear":  # the Bin, for good: only what the page showed in it, and only if still there
            return clear(s, set(ids(s, body.get("ids", []))))
        elif action == "create":
            create(s, body)
        elif action == "rename":
            find(s, body.get("id"))["name"] = library.clean_name(body.get("name"))
        elif action == "delete":
            delete(s, body.get("id"))
        elif action == "regroup":  # bubbles moved, or Undo: the new members of each group that changed
            for gid, members in body["groups"].items():
                find(s, gid)["items"] = ids(s, members)
            for g in body.get("new", []):  # Auto-sort's new groups, confirmed; drop: Undo of that
                create(s, g)["items"] = ids(s, g["items"])
            for gid in body.get("drop", []):
                delete(s, gid)
        elif action == "place":  # a group's circle dragged on the canvas
            for gid, (x, y) in (body.get("places") or {body.get("id"): (body.get("x"), body.get("y"))}).items():  # and those it pushed
                place(s, "loose" if gid == "loose" else find(s, gid)["id"], {"x": x, "y": y})
        else:
            raise ValueError(f"Unknown action: {action}")
        write(s)
        return s


def retitle(s, item_id, words):
    """New words for an item. A search then looks for them, and a text is them, so those two get a new key."""
    i = next((i for i in s["items"] if i["id"] == item_id and not i.get("gone")), None)
    if not i:
        raise ValueError("That isn't on the Shelf any more.")
    words = words.strip()[:50000] if i["source"] == "TEXT" else " ".join(words.split())[:300]
    if not words:
        raise ValueError("It needs some words.")
    new = {"title": words}
    if i["source"] == "TEXT":
        new["key"] = item_of({"text": words})["key"]
    elif i["source"] == "SEARCH":
        u = urllib.parse.urlsplit(i["url"])
        q = dict(urllib.parse.parse_qsl(u.query))
        q[next(k for k in ("q", "wd", "word") if q.get(k))] = words
        new["url"] = u._replace(query=urllib.parse.urlencode(q)).geturl()
        new["key"] = sources.canonical(new["url"])
    if any(o["key"] == new.get("key") and o is not i and not o.get("gone") for o in s["items"]):
        raise ValueError("That's already on the Shelf.")
    i.update(new)


def clear(s, picked):
    out = [i for i in s["items"] if i["id"] in picked and i.get("gone")]
    lost = {i["id"] for i in out}
    s["items"] = [i for i in s["items"] if i["id"] not in lost]
    for g in s["groups"]:
        g["items"] = [i for i in g["items"] if i not in lost]
    pics = [{i.get(k) for i in items for k in ("thumb", "image")} - {None, ""} for items in (out, s["items"])]
    write(s)  # before the pictures go: a failure here must not leave bubbles without theirs
    for name in pics[0] - pics[1]:
        (DIR / "pics" / name).unlink(missing_ok=True)
    log.info("Shelf: cleared %d from the Bin", len(out))
    return s


def create(s, body):
    name = library.clean_name(body.get("name"))
    if any(g["name"].lower() == name.lower() for g in s["groups"]):
        raise ValueError(f"There's already a group called {name}.")
    used = {g["id"] for g in s["groups"]}
    back = body.get("id")  # Undo of a merge: the group as it was, unless its number is taken by now
    g = {"id": back if type(back) is int and back > 0 and back not in used else max(used, default=0) + 1, "name": name, "items": []}
    s["groups"] = sorted([*s["groups"], g], key=lambda g: g["id"])
    if "x" in body:
        place(s, g["id"], body)
    return g


def delete(s, gid):
    s["groups"] = [g for g in s["groups"] if g["id"] != gid]
    s.get("places", {}).pop(str(gid), None)


def place(s, gid, body):
    x, y = body.get("x"), body.get("y")
    if not all(isinstance(v, (int, float)) and abs(v) < 1e6 for v in (x, y)):
        raise ValueError("Not a place on the Shelf.")
    s.setdefault("places", {})[str(gid)] = [round(x), round(y)]
