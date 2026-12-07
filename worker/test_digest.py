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

assert mmss(75) == "01:15" and mmss(3725) == "1:02:05" and mmss(None) == "00:00"

with tempfile.TemporaryDirectory() as d:
    digest.DOCS = Path(d)

    def entry(n, added, title):
        return {"n": n, "title": title, "source": "YT", "added": added, "processed": added, "duration": 60,
                "verdict": {"text": "ok"}, "takeaways": [{"type": "tip"}, {"type": "insight"}, {"type": "tip"}]}

    digest.write_index(entry(1, "2026-12-01T00:00:00+00:00", "old"))
    digest.write_index(entry(2, "2026-12-05T00:00:00+00:00", "new"))
    digest.write_index(entry(1, "2026-12-01T00:00:00+00:00", "old, redone"))  # reprocessing replaces the row
    rows = json.loads((Path(d) / "data" / "index.json").read_text(encoding="utf-8"))
    assert [r["n"] for r in rows] == [2, 1], rows
    assert rows[1]["title"] == "old, redone" and rows[1]["kinds"] == ["insight", "tip"], rows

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
digest.build_entry = lambda *a: (_ for _ in ()).throw(RuntimeError("connection reset"))
issue = {"number": 9, "title": "https://youtu.be/x", "body": "", "created_at": "2026-12-07T00:00:00Z", "labels": []}
digest.process(issue)
assert ("label", "retried", None) in calls and ("label", "failed", None) not in calls, calls
calls.clear()
digest.process(dict(issue, labels=[{"name": "retried"}]))
assert ("label", "failed", None) in calls and ("gh", "comments") in calls, calls

import summarize  # noqa: E402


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

print("all tests passed")
