"""Run: python worker/test_digest.py"""
import json
import tempfile
from pathlib import Path

import digest
from sources import detect, find_url, mmss

cases = {
    "https://www.youtube.com/watch?v=abc": "YT",
    "https://youtu.be/abc?t=3": "YT",
    "https://youtube.com/shorts/Qx81": "SHORTS",
    "https://www.bilibili.com/video/BV1xx411c7mD": "BILI",
    "https://b23.tv/Xq7Pz1": "BILI",
    "https://x.com/someone/status/1234567890": "X",
    "https://twitter.com/someone/status/1234567890?s=20": "X",
    "http://xhslink.com/a/8Kq2Lm": "XHS",
    "https://www.xiaohongshu.com/explore/66aa": "XHS",
    "https://example.com/post": "WEB",
}
for url, code in cases.items():
    assert detect(url) == code, (url, detect(url))

share = "【独立游戏 Steam 页面优化 9 条】 http://xhslink.com/a/8Kq2Lm，复制本条信息，打开小红书App查看"
assert find_url(share) == "http://xhslink.com/a/8Kq2Lm", find_url(share)
assert find_url("see https://example.com/a.") == "https://example.com/a"
assert find_url("no link here") is None
assert find_url("(see https://en.wikipedia.org/wiki/Go_(game)).") == "https://en.wikipedia.org/wiki/Go_(game)"

assert mmss(75) == "01:15" and mmss(3725) == "1:02:05" and mmss(None) == "00:00"

with tempfile.TemporaryDirectory() as d:
    digest.DOCS = Path(d)

    def entry(n, added, title):
        return {"n": n, "title": title, "source": "YT", "added": added, "processed": added, "duration": 60, "key": f"YT:{n}",
                "verdict": {"text": "ok"}, "takeaways": [{"type": "tip"}, {"type": "insight"}, {"type": "tip"}]}

    digest.write_index(entry(1, "2026-12-01T00:00:00+00:00", "old"))
    digest.write_index(entry(2, "2026-12-05T00:00:00+00:00", "new"))
    digest.write_index(dict(entry(1, "2026-12-01T00:00:00+00:00", "old, redone"), original_title="原来的标题"))  # reprocessing replaces the row
    rows = json.loads((Path(d) / "data" / "index.json").read_text(encoding="utf-8"))
    assert [r["n"] for r in rows] == [2, 1], rows
    assert rows[1]["title"] == "old, redone" and rows[1]["kinds"] == ["insight", "tip"], rows
    assert rows[1]["original_title"] == "原来的标题" and "original_title" not in rows[0], rows

with tempfile.TemporaryDirectory() as d:  # settings file: comments, blanks, reload, removal
    import os

    env = Path(d) / ".env"
    digest.ENV_FILE = env
    env.write_text('# comment\nDIGEST_MODEL=claude-test  # inline note\nDIGEST_LANG=\nDIGEST_POLL_SECONDS=30\nTEST_DIGEST_KEY="abc"\n', encoding="utf-8")
    digest.load_settings()
    assert (digest.MODEL, digest.LANG, digest.POLL_SECONDS, os.environ["TEST_DIGEST_KEY"]) == ("claude-test", "English", 30, "abc")
    env.write_text("DIGEST_POLL_SECONDS=soon\n", encoding="utf-8")
    digest.load_settings()
    assert (digest.MODEL, digest.POLL_SECONDS, "TEST_DIGEST_KEY" in os.environ) == ("", 60, False)

calls = []  # failed links: first failure retries once, second marks failed with a comment
digest.set_label = lambda n, add=None, remove=None: calls.append(("label", add, remove))
digest.gh = lambda path, *a: calls.append(("gh", path.rsplit("/", 1)[-1]))
digest.sources.title_of = lambda url, cookies=None: ""  # no network in tests
digest.build_entry = lambda *a: (_ for _ in ()).throw(RuntimeError("connection reset"))
issue = {"number": 9, "title": "https://youtu.be/x", "body": "", "created_at": "2026-12-07T00:00:00Z", "labels": []}
digest.process(issue)
assert ("label", "retried", None) in calls and ("label", "failed", None) not in calls, calls
calls.clear()
digest.process(dict(issue, labels=[{"name": "retried"}]))
assert ("label", "failed", None) in calls and ("gh", "comments") in calls, calls
assert digest.STATUS["state"] == "idle"

# Same video or post, other link forms: one key
from sources import canonical  # noqa: E402

same = [
    ["https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s", "https://youtu.be/dQw4w9WgXcQ?si=abc&t=10", "https://m.youtube.com/watch?feature=share&v=dQw4w9WgXcQ",
     "https://youtube.com/shorts/dQw4w9WgXcQ?feature=share", "https://www.youtube.com/live/dQw4w9WgXcQ?si=x", "https://www.youtube.com/embed/dQw4w9WgXcQ"],
    ["https://www.bilibili.com/video/BV1GJ411x7h7/?spm_id_from=333.1007&vd_source=ab", "https://m.bilibili.com/video/BV1GJ411x7h7?t=30", "https://bilibili.com/video/BV1GJ411x7h7?p=1"],
    ["https://x.com/skirano/status/2128907172826288167?s=20", "https://twitter.com/someone_else/status/2128907172826288167/photo/1", "https://fxtwitter.com/a/status/2128907172826288167"],
    ["https://www.xiaohongshu.com/explore/66aa0000000000000000abcd?xsec_token=x&xsec_source=pc_share", "https://www.xiaohongshu.com/discovery/item/66aa0000000000000000abcd?app_platform=ios"],
    ["https://example.com/post/?utm_source=x&id=3#top", "http://www.example.com/post?id=3&fbclid=abc"],
]
for links in same:
    keys = {canonical(u) for u in links}
    assert len(keys) == 1, (links, keys)
different = ["https://www.bilibili.com/video/BV1GJ411x7h7?p=2", "https://www.bilibili.com/video/BV1GJ411x7h7", "https://example.com/post?id=4",
             "https://example.com/post?id=3", "https://example.com/other"]
assert len({canonical(u) for u in different}) == len(different)
assert canonical(same[0][0]) == "YT:dQw4w9WgXcQ" and canonical(same[2][0]) == "X:2128907172826288167"

# A link already processed: closed as a duplicate, nothing rebuilt
with tempfile.TemporaryDirectory() as tmp:
    real_docs = digest.DOCS
    digest.DOCS = Path(tmp)
    (digest.DOCS / "data").mkdir()
    (digest.DOCS / "data" / "index.json").write_text(json.dumps([{"n": 3, "key": "YT:dQw4w9WgXcQ"}]), encoding="utf-8")
    calls.clear()
    digest.process(dict(issue, title="look https://youtu.be/dQw4w9WgXcQ?t=5"))
    assert ("label", "duplicate", None) in calls and ("label", "processing", None) not in calls, calls

    # Add from the page: the worker opens the issue, then names it after the video
    assert digest.add_link({"url": "https://youtu.be/dQw4w9WgXcQ?t=9"}) == {"dup": 3}
    for bad in ("javascript:alert(1)", "not a link", ""):
        try:
            digest.add_link({"url": bad})
            raise AssertionError(bad)
        except ValueError:
            pass
    sent = []
    digest.gh = lambda path, *a: sent.append((path, a)) or {"number": 12}
    digest.sources.title_of = lambda url, cookies=None: "  A   video\ntitle "
    assert digest.add_link({"url": "https://youtu.be/new1", "note": "why"}) == {"n": 12}
    assert digest.WAKE.wait(5)
    assert sent[0][1] == ("-f", "title=https://youtu.be/new1", "-f", "body=https://youtu.be/new1\n\nwhy"), sent
    assert sent[1] == (f"repos/{digest.REPO}/issues/12", ("-X", "PATCH", "-f", "title=A video title")), sent
    digest.DOCS = real_docs

import summarize  # noqa: E402

# Reprocess with another AI: that AI's default model, only in this context
_calls = []
_real = summarize.codex_call, summarize.claude_call
summarize.codex_call = lambda model, *a: _calls.append(("codex", model))
summarize.claude_call = lambda model, *a: _calls.append(("claude", model))
os.environ["DIGEST_AI"], os.environ["DIGEST_MODEL"] = "codex", "gpt-x"
summarize.call("gpt-x", "s", "c", None, "low")
_tok = summarize.AI.set("claude")
summarize.call("gpt-x", "s", "c", None, "low")
summarize.AI.reset(_tok)
summarize.call("gpt-x", "s", "c", None, "low")
assert _calls == [("codex", "gpt-x"), ("claude", summarize.CLAUDE_MODEL), ("codex", "gpt-x")], _calls
summarize.codex_call, summarize.claude_call = _real
del os.environ["DIGEST_AI"], os.environ["DIGEST_MODEL"]


def objects(node):
    if isinstance(node, dict):
        yield from ([node] if node.get("type") == "object" else [])
        for v in node.values():
            yield from objects(v)
    elif isinstance(node, list):
        for v in node:
            yield from objects(v)


strict = summarize.strict_schema(summarize.Summary.model_json_schema())
found = list(objects(strict))
assert len(found) >= 6 and all(o["additionalProperties"] is False and o["required"] == list(o["properties"]) for o in found)

import qwen  # noqa: E402

log = "Here is the log:\n[00:05] SAY: Hello there\n [01:02] SEE: Slide: 3 tips\nnot a line\n[1:00:10] SAY: late"
assert qwen.parse_log(log, offset=120) == [(125.0, "SAY: Hello there"), (182.0, "SEE: Slide: 3 tips"), (3730.0, "SAY: late")]
sse = [b'data: {"choices":[{"delta":{"content":"[00:01] SAY:"}}],"usage":null}\n', b"\n",
       b'data: {"choices":[{"delta":{"content":" hi"}}],"usage":null}\n',
       b'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":3}}\n', b"data: [DONE]\n"]
assert qwen.read_stream(sse) == ("[00:01] SAY: hi", {"prompt_tokens": 10, "completion_tokens": 3})

# The watch log is saved per video: a restart or a Reprocess doesn't pay Qwen again, a new Qwen model does
with tempfile.TemporaryDirectory() as tmp:
    _real_q = qwen.shrink, qwen.ask, qwen.MODEL, os.environ.get("DASHSCOPE_API_KEY")
    os.environ["DASHSCOPE_API_KEY"] = "test"
    asked = []
    qwen.shrink = lambda video, work: [(0.0, "p0"), (60.0, "p1")]
    qwen.ask = lambda piece: asked.append(piece) or "[00:05] SAY: 你好"
    saved = Path(tmp) / "qwen" / "v.json"
    first = qwen.watch(Path("v.mp4"), Path(tmp), saved)
    assert first == [(5.0, "SAY: 你好"), (65.0, "SAY: 你好")] and len(asked) == 2
    assert qwen.watch(Path("v.mp4"), Path(tmp), saved) == first and len(asked) == 2
    qwen.MODEL = "qwen-next"
    qwen.watch(Path("v.mp4"), Path(tmp), saved)
    assert len(asked) == 4
    qwen.ask = lambda piece: (_ for _ in ()).throw(OSError("down"))
    qwen.MODEL = "qwen-other"
    assert qwen.watch(Path("v.mp4"), Path(tmp), saved) == []  # a failure saves nothing
    assert json.loads(saved.read_text(encoding="utf-8"))["model"] == "qwen-next"
    qwen.shrink, qwen.ask, qwen.MODEL = _real_q[:3]
    if _real_q[3] is None:
        del os.environ["DASHSCOPE_API_KEY"]

# Whisper first; Qwen (paid) only for a video without speech
_real_v = digest.sources.transcribe, qwen.watch
paid = []
qwen.watch = lambda *a: paid.append(a) or [(1.0, "SEE: a slide")]
digest.sources.transcribe = lambda video, model: [(0.0, "hello")]
assert digest.video_text("v", "u", Path(".")) == ([(0.0, "hello")], f"whisper-{digest.WHISPER}") and not paid
digest.sources.transcribe = lambda video, model: []
assert digest.video_text("v", "u", Path(".")) == ([(1.0, "SEE: a slide")], qwen.MODEL) and len(paid) == 1
qwen.watch = lambda *a: []
assert digest.video_text("v", "u", Path(".")) == ([], "")
digest.sources.transcribe, qwen.watch = _real_v

import sorter  # noqa: E402

assert sorter.list_id("https://www.youtube.com/watch?v=abc&list=PLx-1_y") == "PLx-1_y"
assert sorter.list_id(" watch later ") == "WL" and sorter.list_id("WL") == "WL"
assert sorter.list_id("https://www.bilibili.com/watchlater/#/list") == "BWL" == sorter.list_id("bwl")
assert sorter.list_id("https://space.bilibili.com/123/favlist?fid=81173435&ftype=create") == "BF81173435"
assert sorter.list_id("https://www.bilibili.com/medialist/detail/ml81173435") == "BF81173435" == sorter.list_id("BF81173435")

import bili  # noqa: E402

_calls = []
def _fake(path, cookies, params=None, form=None):
    _calls.append((path, params, form))
    if path.endswith("toview/web"):
        return {"list": [{"aid": 7, "bvid": "BV7", "title": "标题", "owner": {"name": "UP", "face": "http://i0.hdslb.com/f.jpg"},
                          "duration": 60, "pic": "http://i1.hdslb.com/p.jpg", "pubdate": 1700000000, "add_at": 1700000100}]}
    if path.endswith("resource/list"):
        more = params["pn"] == 1
        return {"info": {"title": "默认收藏夹"}, "has_more": more, "medias": [
            {"id": params["pn"], "bvid": f"BV{params['pn']}", "title": "t", "type": 2, "upper": {}, "cover": "", "pubtime": 0, "fav_time": 0},
            {"id": 99, "bvid": "AU", "title": "audio", "type": 12}]}
    if form and "bad" in form.get("resources", "") + str(form.get("aid", "")):
        raise RuntimeError("Bilibili said: nope")
    return {}
_real_call, bili.call = bili.call, _fake
_real_sleep, bili.time.sleep = bili.time.sleep, lambda s: None
w = bili.watch_later({})
assert w["id"] == "BWL" and w["items"][0] == {"id": "BV7", "aid": 7, "title": "标题", "channel": "UP", "duration": 60,
    "thumb": "https://i1.hdslb.com/p.jpg", "url": "https://www.bilibili.com/video/BV7", "posted": "2023-11-14T22:13:20+00:00",
    "avatar": "https://i0.hdslb.com/f.jpg", "added": "2023-11-14T22:15:00+00:00"}
f = bili.favourites("5", {})
assert f["title"] == "默认收藏夹" and [i["id"] for i in f["items"]] == ["BV1", "BV2"]  # two pages, audio skipped
_calls.clear()
assert bili.remove("BF5", [{"id": "BV1", "aid": 1}, {"id": "BV2", "aid": 2}], {}) == (["BV1", "BV2"], []) and len(_calls) == 1
assert bili.remove("BF5", [{"id": "BV1", "aid": 1}, {"id": "BVx", "aid": "bad"}], {}) == (["BV1"], ["BVx"])  # batch refused: one each
assert bili.remove("BWL", [{"id": "BV7", "aid": 7}, {"id": "BVx", "aid": "bad"}], {}) == (["BV7"], ["BVx"])
bili.call, bili.time.sleep = _real_call, _real_sleep
try:
    sorter.list_id("../../secrets")
    raise AssertionError("list_id accepted a path")
except ValueError:
    pass

with tempfile.TemporaryDirectory() as tmp:
    vids = [{"id": v, "title": v, "channel": "c", "duration": 60} for v in "abcde"]
    sorter.fetch_playlist = lambda pid: {"id": pid, "title": "T", "items": [dict(v) for v in vids]}
    looked = []
    sorter.oembed_title = lambda vid: looked.append(vid) or ({"a": "原标题", "b": "原b"}.get(vid))  # c-e: private or offline
    store = sorter.Store(tmp)
    assert store.load("WL")["items"][0]["title"] == "原标题" and store.get("WL")["items"][2]["title"] == "c"
    assert sorted(looked) == list("abcde")
    store.save("WL", {"a": "remove", "b": "keep", "c": "export", "zz": "remove", "d": "bogus"}, ["e", "zz"])
    s = store.get("WL")
    assert s["choice"] == {"a": "remove", "b": "keep", "c": "export"} and s["later"] == ["e"]  # unknown ids and choices dropped
    res = store.apply("WL", remove_exported=False)
    assert res["remove"] == ["a"] and [i["url"] for i in res["items"]] == ["https://www.youtube.com/watch?v=c"]
    assert Path(res["export"]).read_text() == "https://www.youtube.com/watch?v=c\n"
    assert json.loads(Path(res["export"]).with_suffix(".json").read_text(encoding="utf-8"))[0]["title"] == "c"
    assert len(json.loads(Path(res["backup"]).read_text(encoding="utf-8"))["items"]) == 5
    assert store.get("WL")["choice"]["c"] == "export"  # stays until it reaches the Digest
    store.sent("WL", "c", remove=False)
    store.sent("WL", "b", remove=True)  # not an export: unchanged
    assert store.get("WL")["choice"]["c"] == "keep" and store.get("WL")["choice"]["b"] == "keep"
    assert store.get("WL")["sent"] == ["c"]  # Review lists these apart from the unwanted ones
    store.removed("WL", ["a"])

    class _IE:  # stands in for yt-dlp's signed YouTube call
        is_authenticated = True
        calls = []
        def initialize(self): pass
        def _call_api(self, ep, body, vid):
            self.calls.append(body)
            return {"status": "STATUS_SUCCEEDED" if body["actions"] else "STATUS_FAILED"}
    class _Y:
        def __enter__(self): return self
        def __exit__(self, *a): pass
        def get_info_extractor(self, name): return _IE()
    _ydl, sorter.ydl = sorter.ydl, lambda: _Y()
    sorter.remove_videos("WL", ["x", "y", "z"])
    assert len(_IE.calls) == 1 and [a["removedVideoId"] for a in _IE.calls[0]["actions"]] == ["x", "y", "z"]
    try:
        sorter.remove_videos("WL", [])
        raise AssertionError("a failed removal passed")
    except RuntimeError:
        pass
    _rv, sorter.remove_videos = sorter.remove_videos, lambda pid, ids: (_ for _ in ()).throw(RuntimeError("no")) if "bad" in ids else None
    assert sorter.remove_batch("WL", ["x", "y"]) == (["x", "y"], [])
    assert sorter.remove_batch("WL", ["x", "bad", "y"]) == (["x", "y"], ["bad"])  # one bad video doesn't block the batch
    sorter.remove_videos, sorter.ydl = _rv, _ydl
    vids = vids[1:] + [{"id": "f", "title": "f", "channel": "c", "duration": 1}]  # YouTube now has b-f
    looked.clear()
    s = store.load("WL")
    assert "b" not in looked and sorted(looked) == list("cdef")  # b's saved title reused; c-e failed before, f is new
    assert s["items"][0]["title"] == "原b"
    assert [i["id"] for i in s["items"]] == list("bcdef") and s["choice"] == {"b": "keep", "c": "keep"} and s["later"] == ["e"] and s["sent"] == ["c"]
    import sources as _src
    pages = []
    _src.youtube_page = lambda vid: pages.append(vid) or ({"posted": "2026-12-02", "avatar": "https://a"} if vid != "d" else {})
    assert store.meta("WL", "b") == store.meta("WL", "b") == {"posted": "2026-12-02", "avatar": "https://a"}
    assert store.meta("WL", "d") == {} and store.meta("WL", "d") == {} and pages == ["b", "d", "d"]  # saved once; failures retried
    try:
        store.meta("WL", "zz")
        raise AssertionError("looked up a video outside the list")
    except ValueError:
        pass
    vids = vids[1:]  # b leaves the list: its saved lookup goes too
    assert store.load("WL")["meta"] == {}
    (sorter.DIR / "login.json").write_text('{"source": "firefox"}')
    assert store.lists() == [{"id": "WL", "title": "T", "count": 4, "left": 3, "pending": 0}] and sorter.login_source() == "firefox"
    (sorter.DIR / "login.json").unlink()
    store.save("WL", {"c": "keep", "d": "keep", "e": "remove", "f": "shelf"}, [])
    assert [(l["left"], l["pending"]) for l in store.lists()] == [(0, 2)]  # all sorted, but not finished
    assert store.removed("WL", ["c"])["sent"] == []

    for k in ("COOKIES_FILE", "COOKIES_BROWSER"):
        digest.os.environ.pop(k, None)
    assert not sorter.logged_in()
    sorter.write_cookies([{"domain": ".youtube.com", "path": "/", "secure": True, "expires": 1.9e9, "name": "LOGIN_INFO", "value": "v"},
                          {"domain": "www.youtube.com", "path": "/", "secure": False, "expires": -1, "name": "s", "value": "x"}],
                         sorter.DIR / "cookies.txt")
    assert (sorter.DIR / "cookies.txt").read_text().splitlines()[1:] == [
        ".youtube.com\tTRUE\t/\tTRUE\t1900000000\tLOGIN_INFO\tv", "www.youtube.com\tFALSE\t/\tFALSE\t0\ts\tx"]
    assert sorter.logged_in() and sorter.ydl().params["cookiefile"] == str(sorter.DIR / "cookies.txt")

    # A failed Bilibili download names the login, and says so when a saved one was already used
    def _refuse(*a, **k): raise _src.yt_dlp.utils.DownloadError("ERROR: HTTP Error 403: Forbidden")
    _fy, _src.fetch_ytdlp = _src.fetch_ytdlp, _refuse
    def why():
        try: _src.fetch("https://b23.tv/x", Path(tmp), None)
        except RuntimeError as e: return str(e)
    assert why() == "Bilibili usually needs your login (HTTP Error 403: Forbidden)"  # a YouTube login doesn't count
    sorter.write_cookies([{"domain": ".bilibili.com", "path": "/", "secure": True, "expires": 1.9e9, "name": "SESSDATA", "value": "v"}], sorter.DIR / "cookies.txt")
    assert why() == "Bilibili refused it even with your saved login (HTTP Error 403: Forbidden)"
    _src.fetch_ytdlp = _fy

    # Bilibili downloads go in pieces and with that login; YouTube's go without it
    class _Stop(Exception): pass
    seen = []
    def _spy(opts): seen.append(opts); raise _Stop
    _yd, _src.yt_dlp.YoutubeDL = _src.yt_dlp.YoutubeDL, _spy
    for code in ("BILI", "YT"):
        try: _src.fetch_ytdlp("u", Path(tmp), code, None)
        except _Stop: pass
    _src.yt_dlp.YoutubeDL = _yd
    assert seen[0]["http_chunk_size"] and "SESSDATA" in seen[0]["cookiefile"].getvalue() and "cookiefile" not in seen[1]

    sorter.site_login({"site": "BILI", "firefox": True})
    assert sorter.login_source() == "firefox"
    (sorter.DIR / "login.json").unlink()
    try:
        sorter.site_login({"site": "WEB"})
        raise AssertionError("opened a login for any site")
    except ValueError:
        pass
    sorter.login["state"] = "waiting"
    try:
        digest.retry({"n": 1})
        raise AssertionError("retried before the login was read")
    except ValueError:
        sorter.login["state"] = "idle"

import library  # noqa: E402
import summarize as _s  # noqa: E402

with tempfile.TemporaryDirectory() as tmp:
    docs = Path(tmp)
    (docs / "data").mkdir()
    (docs / "entries").mkdir()
    library.DOCS, library.LIB, library.GROUPS = docs, docs / "data" / "library.json", docs / "data" / "groups"
    library.schedule_push = lambda: None
    for n in (1, 2, 3):
        (docs / "entries" / f"{n}.json").write_text(json.dumps({"n": n, "title": f"T{n}", "verdict": {"text": "v"}, "tldr": "t", "tags": ["ue"],
                                                                 "takeaways": [{"type": "tip", "text": f"tip {n}"}], "tools": []}), encoding="utf-8")
    (docs / "data" / "index.json").write_text(json.dumps([{"n": n} for n in (1, 2, 3)]), encoding="utf-8")

    s = library.post("create", {"name": "  Unreal   Engine ", "entries": [1, "2", 99, "x"]})
    g = s["groups"][0]
    assert g["id"] == 1 and g["name"] == "Unreal Engine" and g["entries"] == [1, 2]  # unknown entries dropped
    for bad in ({"name": "unreal engine"}, {"name": "  "}):
        try:
            library.post("create", bad)
            raise AssertionError(bad)
        except ValueError:
            pass
    library.post("add", {"id": 1, "entries": [3, 3]})
    library.post("remove", {"id": 1, "n": 2})
    library.post("archive", {"n": 2, "on": True})
    library.post("archive", {"n": 77, "on": True})
    assert library.read() == {"groups": [{"id": 1, "name": "Unreal Engine", "entries": [1, 3], "digested": [], "digestedAt": None}], "archived": [2]}
    library.post("archive", {"n": 2, "on": False})
    assert library.read()["archived"] == []
    library.post("archive", {"ns": [1, 2, 77], "on": True})  # bulk, from Select
    assert library.read()["archived"] == [1, 2]
    library.post("archive", {"ns": [1, 2], "on": False})
    library.post("add", {"id": 1, "entries": [2]})
    library.post("remove", {"id": 1, "ns": [1, 2]})
    assert library.read()["groups"][0]["entries"] == [3]
    library.post("add", {"id": 1, "entries": [1]})

    # Reprocess: reopen the issues, swap the AI label, check now
    sent, labelled = [], []
    digest.gh = lambda path, *a: sent.append((path, a))
    digest.set_label = lambda n, add=None, remove=None: labelled.append((n, add, remove))
    digest.WAKE.clear()
    assert digest.reprocess({"ns": [2, "3", 99], "ai": "claude"}) == {"ns": [2, 3]}
    assert (2, "ai:claude", None) in labelled and (3, None, "ai:codex") in labelled and (2, None, "failed") in labelled
    assert sent == [(f"repos/{digest.REPO}/issues/{n}", ("-X", "PATCH", "-f", "state=open")) for n in (2, 3)] and digest.WAKE.is_set()
    for bad in ({"ns": [99]}, {"ns": [2], "ai": "gpt"}):
        try:
            digest.reprocess(bad)
            raise AssertionError(bad)
        except ValueError:
            pass

    # Links still in the queue: groups keep them; Retry clears the failed label
    library.WAITING = lambda: {12}
    library.post("add", {"id": 1, "entries": [12, 13]})
    assert library.read()["groups"][0]["entries"] == [1, 3, 12], library.read()
    library.post("remove", {"id": 1, "ns": [12]})
    library.WAITING = lambda: (_ for _ in ()).throw(AssertionError("asked GitHub for known entries"))
    library.post("add", {"id": 1, "entries": [2]})  # all entries already: no GitHub call
    library.post("remove", {"id": 1, "ns": [2]})
    library.WAITING = lambda: set()
    digest.waiting = lambda: {12}
    labelled.clear()
    digest.WAKE.clear()
    assert digest.retry({"n": "12"}) == {"n": 12} and (12, None, "failed") in labelled and digest.WAKE.is_set()
    try:
        digest.retry({"n": 5})
        raise AssertionError("retried a closed issue")
    except ValueError:
        pass

    seen = {}

    def fake_digest(name, text, model, lang="English"):
        seen["text"] = text
        return _s.GroupDigest(overview="o", sections=[_s.GroupSection(title="s", points=[_s.GroupPoint(text="p", entries=[1, 2, 3])])],
                              mentions=[_s.GroupMention(name="UE", kind="tool", what="engine", entries=[3, 9])])

    _s.group_digest = fake_digest
    library.digest_group(1)
    d = library.group_digest(1)
    assert "#1: T1" in seen["text"] and "tip 3" in seen["text"] and "#2" not in seen["text"]
    assert d["entries"] == [1, 3] and d["sections"][0]["points"][0]["entries"] == [1, 3] and d["mentions"][0]["entries"] == [3]
    assert library.read()["groups"][0]["digested"] == [1, 3]

    _s.suggest_group = lambda text, groups, skip, model: _s.GroupSuggestion(name="Art", why="w", entries=[1, 2, 3])
    try:
        library.suggest([])  # only entry 2 is outside groups
        raise AssertionError("suggested from one entry")
    except RuntimeError:
        pass
    library.post("remove", {"id": 1, "n": 3})
    assert library.suggest([])["entries"] == [2, 3]  # grouped entry 1 dropped
    library.post("delete", {"id": 1})
    assert library.read()["groups"] == [] and library.group_digest(1) is None

import subprocess  # noqa: E402
import sources  # noqa: E402

with tempfile.TemporaryDirectory() as tmp:  # frames wait for the shot to finish: red 3 s, then blue 3 s
    v = Path(tmp) / "cut.mp4"
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=red:s=160x90:d=3:r=10",
                    "-f", "lavfi", "-i", "color=blue:s=160x90:d=3:r=10", "-filter_complex", "concat=n=2", str(v)], check=True)
    assert abs(sources.settle(v, 0.5) - 2.5) < 0.3, sources.settle(v, 0.5)  # just before the cut
    assert sources.settle(v, 3.5) == 3.5  # no cut ahead: unchanged

import shelf  # noqa: E402

with tempfile.TemporaryDirectory() as tmp:  # Shelf: add, dedupe, groups, remove and Undo; no network
    shelf.DIR = Path(tmp) / "shelf"
    library.schedule_push = lambda *_: None
    shelf.look_soon = lambda: None  # the tests call look() themselves
    shelf.PAUSE = 0
    peeked, fetched = [], []
    _peek, _resolve, _save = sources.peek, sources.resolve, shelf.save_thumb
    sources.peek = lambda url: peeked.append(url) or {"title": "Peeked", "author": "Chan", "duration": 61, "thumb": "http://i0.hdslb.com/x.jpg"}
    sources.resolve = lambda url: "https://x.com/a/status/123" if "b23.tv" in url else url
    shelf.save_thumb = lambda url, path: fetched.append(url) or True
    try:
        shelf.add([{"text": "no clone yet"}])
        raise AssertionError("saved outside the private repo")
    except RuntimeError:
        pass
    (shelf.DIR / ".git").mkdir(parents=True)
    r = shelf.add([{"url": "https://youtu.be/abcdefghijk", "title": "Known", "duration": 30},
                   {"url": "https://www.bilibili.com/video/BV1xx411c7mD", "title": ""}])
    assert r == {"added": [1, 2], "dup": []} and not peeked and shelf.read()["items"][1]["look"] == ""  # saved before any lookup
    shelf.look()
    assert peeked == ["https://www.bilibili.com/video/BV1xx411c7mD"]  # a title given, and YouTube's thumbnail known: no lookup
    assert sorted(fetched) == ["https://i.ytimg.com/vi/abcdefghijk/mqdefault.jpg", "https://i0.hdslb.com/x.jpg@320w_180h_1c.jpg"]
    a, b = shelf.read()["items"]
    assert (a["key"], a["title"], a["duration"], a["source"]) == ("YT:abcdefghijk", "Known", 30, "YT") and b["author"] == "Chan"
    assert "look" not in a and "look" not in b
    assert shelf.add([{"url": "https://www.youtube.com/watch?v=abcdefghijk&t=5s"}]) == {"added": [], "dup": [1]}  # same video
    assert shelf.post("link", {"url": "https://youtu.be/abcdefghijk"})["dup"] == 1
    shelf.post("link", {"url": "https://x.com/a/status/123"})
    shelf.look()
    assert shelf.read()["items"][-1]["key"] == "X:123" and shelf.read()["items"][-1]["title"] == "Peeked"
    for bad in ({"url": "javascript:alert(1)"}, {"url": ""}):
        try:
            shelf.add([bad])
            raise AssertionError(f"took {bad}")
        except ValueError:
            pass
    shelf.post("create", {"name": "Cool games"})
    shelf.post("regroup", {"groups": {"1": [1, 2, 2, 99]}})
    shelf.post("regroup", {"groups": {"1": [2]}})
    assert shelf.read()["groups"] == [{"id": 1, "name": "Cool games", "items": [2]}]
    shelf.post("place", {"id": 1, "x": 10.4, "y": -3})
    shelf.post("place", {"id": "loose", "x": 0, "y": 0})
    assert shelf.read()["places"] == {"1": [10, -3], "loose": [0, 0]}
    shelf.post("place", {"places": {"1": [20, 5.5], "loose": [1, 2]}})  # a dragged circle and the one it pushed
    assert shelf.read()["places"] == {"1": [20, 6], "loose": [1, 2]}
    for bad in ({"id": 1, "x": "1", "y": 0}, {"id": 1, "x": float("inf"), "y": 0}, {"id": 9, "x": 0, "y": 0}):
        try:
            shelf.post("place", bad)
            raise AssertionError(f"placed {bad}")
        except ValueError:
            pass
    shelf.post("create", {"name": "Tmp", "x": 5, "y": 6})
    assert shelf.read()["places"]["2"] == [5, 6]
    shelf.post("delete", {"id": 2})
    assert "2" not in shelf.read()["places"]
    shelf.post("trash", {"ids": [2], "on": True})
    assert shelf.read()["items"][1]["gone"] and shelf.read()["groups"][0]["items"] == [2]  # Undo keeps its groups
    shelf.post("trash", {"ids": [2], "on": False})
    assert "gone" not in shelf.read()["items"][1]
    shelf.post("trash", {"ids": [2], "on": True})
    assert shelf.add([{"url": "https://www.bilibili.com/video/BV1xx411c7mD"}])["added"] == [2]  # added again: same card back
    assert shelf.thumb_source("WEB:x", "//img.example/a.png") == "https://img.example/a.png" and shelf.thumb_source("WEB:x", "ftp://a") == ""

    # A pile: links, titles, searches and text together; a short link that leads to something already here
    pile = """1. Go (game) - Wikipedia
https://en.wikipedia.org/wiki/Go_(game)
[Docs](https://docs.example.com/a?b=1)
Nice shader (https://shader.example/x)
https://www.google.com/search?q=cozy+game+ui&sxsrf=abc&ei=1
https://google.com/search?ei=2&q=cozy+game+ui
https://www.google.com/search?q=cozy+game+ui&udm=2

make it feel like a letter
36 someone shared this https://b23.tv/zz, copy and open the app"""
    parsed = shelf.parse(pile)
    assert parsed[:3] == [{"url": "https://en.wikipedia.org/wiki/Go_(game)", "title": "Go (game) - Wikipedia"},
                          {"url": "https://docs.example.com/a?b=1", "title": "Docs"}, {"url": "https://shader.example/x", "title": "Nice shader"}], parsed
    assert parsed[6] == {"url": "https://b23.tv/zz", "title": "make it feel like a letter"}  # right above a link: its title
    assert shelf.parse("Two lines\nof one quote") == [{"text": "Two lines\nof one quote"}] and shelf.parse(" \n") == []
    assert shelf.parse("a thought\n\nhttps://a.example/1 https://a.example/2") == [
        {"text": "a thought"}, {"url": "https://a.example/1", "title": ""}, {"url": "https://a.example/2", "title": ""}]
    many = [f"https://example.com/{i}?a=1" for i in range(200)]
    for sep in ("\n", "\r\n", "\n\n", " ", "\t", ", ", ",", ";", "|"):
        assert [p.get("url") for p in shelf.parse(sep.join(many))] == many, repr(sep)
    titles = "Ugly on Steam\n\n繁钦 - Google Search\n\nthe final station - Google Search\n"  # tab titles without their links
    assert shelf.parse(titles) == [{"text": "Ugly on Steam"}, {"url": "https://www.google.com/search?q=%E7%B9%81%E9%92%A6"},
                                   {"url": "https://www.google.com/search?q=the+final+station"}]
    nested = "https://web.archive.org/web/2020/https://example.com/a?u=https://b.example"
    assert shelf.parse(nested) == [{"url": nested, "title": ""}]
    res = shelf.post("paste", {"text": pile + "\nhttp://a"})["result"]
    assert (len(res["added"]), len(res["dup"]), res["bad"]) == (6, 1, 1), res  # the web search twice; "http://a" is no link
    s = shelf.read()
    words = [i for i in s["items"] if i["source"] == "SEARCH"]
    assert [i["title"] for i in words] == ["cozy game ui"] * 2 and "sxsrf" not in words[0]["url"] and "look" not in words[0]
    short = s["items"][-1]["id"]
    shelf.post("regroup", {"groups": {"1": [2, short]}})
    shelf.look()
    s = shelf.read()
    assert short not in [i["id"] for i in s["items"]] and s["groups"][0]["items"] == [2, 3], s["groups"]  # b23.tv led to X:123, item 3
    assert shelf.search("https://www.google.com/maps?q=x") is None and shelf.search("https://notgoogle.com/search?q=x") is None

    peeked.clear()
    fetched.clear()
    shelf.add([{"url": "https://img.example/cat.PNG?w=9"}])
    shelf.look()
    assert not peeked and fetched == ["https://img.example/cat.PNG?w=9"]  # a link to a picture: the picture is its thumbnail

    import base64
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=red:s=2000x1000", "-frames:v", "1", f"{tmp}/big.png"], check=True)
    data = base64.b64encode(Path(tmp, "big.png").read_bytes()).decode()
    n = shelf.post("image", {"data": data, "name": "Red"})["result"]["added"]
    pic = next(i for i in shelf.read()["items"] if [i["id"]] == n)
    assert all(shelf.PIC.fullmatch(pic[k]) and (shelf.DIR / "pics" / pic[k]).exists() for k in ("thumb", "image"))
    for junk in ("bm90IGEgcGljdHVyZQ==", "%%"):
        try:
            shelf.post("image", {"data": junk})
            raise AssertionError("took junk as a picture")
        except ValueError:
            pass
    # New words: a search's link follows, a text gets a new key, a link keeps its own
    typo = shelf.add([{"url": "https://www.google.com/search?q=no+echo+girhub&udm=2"}, {"text": "a thougt"}, {"url": "https://a.example/typo", "title": "Tpyo"}])["added"]
    for item_id, words in zip(typo, ("no  echo github ", "a thought\nin two lines", "Typo")):
        shelf.post("retitle", {"id": item_id, "title": words})
    fixed = {i["id"]: i for i in shelf.read()["items"]}
    a, b, c = (fixed[n] for n in typo)
    assert (a["title"], a["url"]) == ("no echo github", "https://www.google.com/search?q=no+echo+github&udm=2")
    assert b["title"] == "a thought\nin two lines" and (c["title"], c["url"]) == ("Typo", "https://a.example/typo")
    assert shelf.add([{"url": a["url"]}, {"text": b["title"]}, {"url": c["url"]}]) == {"added": [], "dup": typo}  # found by their new words
    again = shelf.add([{"url": "https://www.google.com/search?q=no+echo+girhub&udm=2"}])["added"][0]
    for bad in ({"id": again, "title": "no echo github"}, {"id": again, "title": " "}, {"id": 9999, "title": "x"}):
        try:
            shelf.post("retitle", bad)
            assert False, bad
        except ValueError:
            pass
    shelf.look_up({**c, "title": "Tpyo", "look": ""})  # reworded while its lookup was running
    assert next(i for i in shelf.read()["items"] if i["id"] == c["id"])["title"] == "Typo"

    # The preview: a site that allows it is left to the browser, one that refuses comes as a copy
    import email
    import io
    def answers(headers, body=b"", code=200):
        def urlopen(req, **_):
            r = io.BytesIO(body)
            r.headers, r.geturl = email.message_from_string(headers + "\n\n"), lambda: "https://a.example/moved?a=1&b=2"
            if code != 200:
                raise shelf.urllib.error.HTTPError(req.full_url, code, "no", r.headers, r)
            return r
        return urlopen
    _open = shelf.urllib.request.urlopen
    top = ('<base href="https://a.example/moved?a=1&amp;b=2" target="_blank"><meta name="referrer" content="no-referrer">'
           '<style>#js_content{visibility:visible!important;opacity:1!important}</style>')
    try:
        for headers, body, code, want in (
            ("Content-Type: text/html", b"<p>", 200, {}),
            ("Content-Type: text/html\nX-Frame-Options: DENY", b"<head lang=x><title>T</title></head><header>", 200,
             {"html": '<head lang=x>' + top + '<title>T</title></head><header>'}),
            ("Content-Type: text/html\nContent-Security-Policy: default-src 'self'; frame-ancestors 'self' https://a.example", b'<p>x<img data-src="y">', 200,
             {"html": top + '<p>x<img src="y">'}),
            ("Content-Type: text/html\nX-Frame-Options: DENY\nContent-Security-Policy: frame-ancestors *", b"<p>", 200, {}),
            ("Content-Type: application/pdf\nX-Frame-Options: SAMEORIGIN", b"%PDF", 200, {"html": ""}),
            ("X-Frame-Options: DENY", b"", 403, {"html": ""}),
            ("Server: x", b"", 429, {"unsure": True}),
        ):
            shelf.urllib.request.urlopen = answers(headers, body, code)
            assert shelf.page(c["id"]) == want, headers
    finally:
        shelf.urllib.request.urlopen = _open
    for bad in (b["id"], 9999):  # a text, and nothing at all
        try:
            shelf.page(bad)
            assert False, bad
        except ValueError:
            pass

    # Auto-sort: only loose items into groups that exist, and nothing is saved
    games = shelf.post("create", {"name": "Auto games"})["groups"][-1]["id"]
    shelf.post("regroup", {"groups": {str(games): [a["id"]]}})
    asked = {}
    _assign = summarize.assign_items
    def _placed(groups, items, model):
        asked.update(groups=groups, items=items)
        return summarize.Placements(placements=[{"item": n, "group": g} for n, g in ((b["id"], games), (c["id"], 999), (a["id"], games), (9999, games))],
                                    new_groups=[{"name": n, "items": i} for n, i in fresh])
    summarize.assign_items, saved = _placed, shelf.read()
    try:
        fresh = [("Lonely", [c["id"], b["id"]])]  # b is placed already, so only one is left: no group
        assert shelf.assign() == {"placed": [[b["id"], str(games)]], "new": []} and shelf.read() == saved
        fresh = [(" New  ideas", [c["id"], again, 9999, c["id"]]), ("auto GAMES", [c["id"], again])]
        assert shelf.assign() == {"placed": [[b["id"], str(games)], [c["id"], "new1"], [again, "new1"]], "new": [{"id": "new1", "name": "New ideas"}]}
        fresh = [("auto GAMES", [c["id"], again])]  # the reader's own group by another way
        assert shelf.assign() == {"placed": [[n, str(games)] for n in (b["id"], c["id"], again)], "new": []}
        # Confirm and its Undo; a name already taken saves nothing at all
        s = shelf.post("regroup", {"groups": {str(games): [a["id"], b["id"]]}, "new": [{"name": "New ideas", "items": [c["id"], again], "x": 5, "y": 6}]})
        made = s["groups"][-1]
        assert (made["name"], sorted(made["items"]), s["places"][str(made["id"])]) == ("New ideas", sorted([c["id"], again]), [5, 6])
        try:
            shelf.post("regroup", {"groups": {str(games): []}, "new": [{"name": "new IDEAS", "items": []}]})
            assert False
        except ValueError:
            assert shelf.read() == s
        s = shelf.post("regroup", {"groups": {str(games): [a["id"]]}, "drop": [made["id"]]})
        assert s["groups"] == saved["groups"] and str(made["id"]) not in s["places"]
        # Two groups merged, and the Undo: the first one is back with its number, place and bubbles. A number in use isn't taken over
        two = shelf.post("create", {"name": "Second", "x": 7, "y": 8})["groups"][-1]["id"]
        before = json.loads(json.dumps(shelf.post("regroup", {"groups": {str(two): [c["id"]]}})))
        first, mine = next(g for g in before["groups"] if g["id"] == games), {"x": 1, "y": 2}
        shelf.post("place", {"id": games, **mine})
        s = shelf.post("regroup", {"groups": {str(two): [c["id"], *first["items"]]}, "drop": [games]})
        assert games not in [g["id"] for g in s["groups"]] and set(s["groups"][-1]["items"]) == {c["id"], *first["items"]}
        s = shelf.post("regroup", {"groups": {str(two): [c["id"]]}, "new": [{**first, **mine}]})
        assert s["groups"] == before["groups"] and s["places"][str(games)] == [1, 2]
        s = shelf.post("create", {"id": games, "name": "Third"})
        assert [g["name"] for g in s["groups"] if g["id"] == games] == [first["name"]] and s["groups"][-1]["name"] == "Third"
        shelf.post("regroup", {"groups": {}, "drop": [two, s["groups"][-1]["id"]]})
        fresh = []
        assert "  - no echo github (search)" in asked["groups"] and f"#{b['id']}: a thought in two lines (text)" in asked["items"]
        assert f"#{c['id']}: Typo (a.example)" in asked["items"] and f"#{a['id']}:" not in asked["items"]
        shelf.post("assign", {})
        for _ in range(100):
            if library.jobs["assign"]["state"] != "running":
                break
            library.threading.Event().wait(0.02)
        assert library.jobs["assign"]["result"]["placed"] == [[b["id"], str(games)]]
    finally:
        summarize.assign_items = _assign
    shelf.post("delete", {"id": games})

    # The Bin: clearing takes only what is in it, with its pictures and its places in groups
    before = shelf.read()["items"]
    keep = next(i["id"] for i in before if i["id"] != pic["id"] and not i.get("gone"))
    shelf.post("regroup", {"groups": {"1": [keep, pic["id"]]}})
    shelf.post("trash", {"ids": [pic["id"]], "on": True})
    s = shelf.post("clear", {"ids": [keep, pic["id"], 999]})
    assert s == shelf.read() and [i["id"] for i in s["items"]] == [i["id"] for i in before if i["id"] != pic["id"]]
    assert s["groups"][0]["items"] == [keep] and not any((shelf.DIR / "pics" / pic[k]).exists() for k in ("thumb", "image"))
    shelf.look_up({**pic, "url": "https://img.example/red.png", "look": ""})  # cleared while its lookup was running
    assert shelf.read() == s
    twins = [shelf.post("image", {"data": data, "name": "Red"})["result"]["added"][0]]
    s = shelf.read()
    s["items"].append({**s["items"][-1], "id": 500, "key": "WEB:same-picture"})
    shelf.write(s)
    shelf.post("trash", {"ids": twins, "on": True})
    shelf.post("clear", {"ids": twins})
    assert (shelf.DIR / "pics" / pic["thumb"]).exists()  # something on the Shelf still shows it

    sources.peek, sources.resolve, shelf.save_thumb = _peek, _resolve, _save

    store = sorter.Store(tmp)  # Sort's Shelf pick: everything the Shelf needs comes from the listing
    sorter.fetch_playlist = lambda pid: {"id": pid, "title": "T", "items": [{"id": "abcdefghijk", "title": "V", "channel": "C", "duration": 9}]}
    sorter.oembed_title = lambda vid: None
    store.load("WL")
    store.save("WL", {"abcdefghijk": "shelf"}, [])
    assert sorter.shelf_link(store.get("WL")["items"][0]) == {"url": "https://www.youtube.com/watch?v=abcdefghijk", "title": "V", "author": "C", "duration": 9, "thumb": ""}
    store.sent("WL", "abcdefghijk", remove=True)  # an export call: not a Shelf pick, unchanged
    assert store.get("WL")["choice"]["abcdefghijk"] == "shelf"
    store.sent("WL", "abcdefghijk", remove=True, choice="shelf")
    assert store.get("WL")["choice"]["abcdefghijk"] == "remove"

print("all tests passed")
