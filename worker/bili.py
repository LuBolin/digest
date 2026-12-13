"""Bilibili lists for the sorter: your watch later (稍后再看) and favourites folders (收藏夹).
Read and edited through the site's own web API with your login cookies, like its pages do."""
import json
import time
import urllib.parse
import urllib.request
from http.cookiejar import MozillaCookieJar

from sources import SSL, UA, iso

WATCH_LATER = "BWL"
HINT = "needs your Bilibili login: log in at bilibili.com in Firefox (or the Log in window), then press Sync"


def is_bili(pid):
    return pid == WATCH_LATER or pid.startswith("BF")


def cookies_from(path):
    """name -> value for bilibili.com from a Netscape cookies.txt."""
    jar = MozillaCookieJar()
    jar.load(path, ignore_discard=True, ignore_expires=True)
    return {c.name: c.value for c in jar if c.domain.endswith("bilibili.com")}


def call(path, cookies, params=None, form=None):
    """One API call; form makes it a POST signed with your csrf token. Returns data, raises on any error code."""
    url = "https://api.bilibili.com" + path + ("?" + urllib.parse.urlencode(params) if params else "")
    data = urllib.parse.urlencode({**form, "csrf": cookies.get("bili_jct", "")}).encode() if form is not None else None
    req = urllib.request.Request(url, data=data, headers={
        "User-Agent": UA, "Referer": "https://www.bilibili.com/", "Cookie": "; ".join(f"{k}={v}" for k, v in cookies.items())})
    with urllib.request.urlopen(req, context=SSL, timeout=20) as r:
        res = json.load(r)
    if res.get("code") == -101:
        raise RuntimeError(f"This list {HINT}.")
    if res.get("code") != 0:
        raise RuntimeError(f"Bilibili said: {res.get('message') or res.get('code')}")
    return res.get("data") or {}


def https(u):
    return "https:" + u.split(":", 1)[1] if (u or "").startswith("http:") else u or ""


def item(bvid, aid, title, owner, duration, pic, pubdate, added):
    return {"id": bvid, "aid": aid, "title": title, "channel": owner.get("name", ""), "duration": duration,
            "thumb": https(pic), "url": f"https://www.bilibili.com/video/{bvid}", "posted": iso(pubdate),
            "avatar": https(owner.get("face", "")), "added": iso(added)}


def watch_later(cookies):
    d = call("/x/v2/history/toview/web", cookies)
    items = [item(e["bvid"], e["aid"], e["title"], e.get("owner") or {}, e.get("duration"), e.get("pic"), e.get("pubdate"), e.get("add_at"))
             for e in d.get("list") or []]
    return {"id": WATCH_LATER, "title": "Bilibili watch later", "items": items}


def favourites(fid, cookies):
    items, title = [], f"Favourites {fid}"
    for pn in range(1, 500):
        d = call("/x/v3/fav/resource/list", cookies, {"media_id": fid, "pn": pn, "ps": 20, "platform": "web"})
        title = (d.get("info") or {}).get("title") or title
        items += [item(m["bvid"], m["id"], m["title"], m.get("upper") or {}, m.get("duration"), m.get("cover"), m.get("pubtime"), m.get("fav_time"))
                  for m in d.get("medias") or [] if m.get("type") == 2]  # 2: video; skips audio and the like
        if not d.get("has_more"):
            break
        time.sleep(0.3)  # 20 per page: a big folder is many calls
    return {"id": f"BF{fid}", "title": title, "items": items}


def remove_one(pid, it, cookies):
    if pid == WATCH_LATER:
        call("/x/v2/history/toview/del", cookies, form={"aid": it["aid"]})
    else:
        call("/x/v3/fav/resource/batch-del", cookies, form={"resources": f"{it['aid']}:2", "media_id": pid[2:], "platform": "web"})


def remove(pid, items, cookies):
    """(removed ids, failed ids). Favourites go in one request; watch later has no batch call, so one each.
    A refused batch falls back to one each, so one bad video doesn't hold back the rest. A lost login raises."""
    if pid != WATCH_LATER and len(items) > 1:
        try:
            call("/x/v3/fav/resource/batch-del", cookies, form={
                "resources": ",".join(f"{it['aid']}:2" for it in items), "media_id": pid[2:], "platform": "web"})
            return [it["id"] for it in items], []
        except RuntimeError as e:
            if HINT in str(e):
                raise
    removed, failed = [], []
    for it in items:
        try:
            remove_one(pid, it, cookies)
            removed.append(it["id"])
        except RuntimeError as e:
            if HINT in str(e):
                raise
            failed.append(it["id"])
        if pid == WATCH_LATER:
            time.sleep(0.3)
    return removed, failed
