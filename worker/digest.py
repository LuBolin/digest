"""Digest worker: turns your open GitHub issues (one link each) into entries on the Digest page.

    python worker/digest.py              run forever: process open issues, then check every minute
    python worker/digest.py --once       process what's open now, then exit
    python worker/digest.py --url LINK   try one link locally; touches neither GitHub nor git

Settings come from the .env file DIGEST_ENV names (default ~/.digest.env), never from this repo.
The running worker reloads that file whenever it changes.
"""
import argparse
import hashlib
import json
import logging
import os
import re
import shutil
import socket
import subprocess
import sys
import threading
import time
import traceback
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import library  # noqa: E402
import qwen  # noqa: E402
import shelf  # noqa: E402
import sorter  # noqa: E402
import sources  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
DOCS = ROOT / "docs"
STATE = Path(os.environ.get("LOCALAPPDATA", Path.home())) / "digest"
ENV_FILE = Path(os.environ.get("DIGEST_ENV", Path.home() / ".digest.env"))
BASE_ENV = set(os.environ)  # variables set outside the file win over it
log = logging.getLogger("digest")

if sys.platform == "win32" and not sys.stderr:  # pythonw: keep ffmpeg, git, gh and claude from flashing console windows
    _popen_init = subprocess.Popen.__init__

    def _no_window(self, *args, **kwargs):
        kwargs.setdefault("creationflags", subprocess.CREATE_NO_WINDOW)
        _popen_init(self, *args, **kwargs)

    subprocess.Popen.__init__ = _no_window


def read_env(path):
    """KEY=value lines; # comments and empty values are skipped, so a blank line means 'use the default'."""
    values = {}
    if path.exists():
        for line in path.read_text(encoding="utf-8-sig").splitlines():
            key, sep, value = line.strip().partition("=")
            value = value.split(" #")[0].strip().strip('"')
            if sep and value and not key.strip().startswith("#"):
                values[key.strip()] = value
    return values


def load_settings():
    global REPO, OWNER, SITE, MODEL, LANG, COOKIES, WHISPER, POLL_SECONDS
    values = read_env(ENV_FILE)
    for key in set(os.environ) - BASE_ENV - set(values):  # removed from the file since the last load
        del os.environ[key]
    for key, value in values.items():
        if key not in BASE_ENV:
            os.environ[key] = value
    REPO = os.environ.get("DIGEST_REPO", "LuBolin/digest")
    OWNER = REPO.split("/")[0]
    SITE = f"https://{OWNER.lower()}.github.io/{REPO.split('/')[1]}/"
    MODEL = os.environ.get("DIGEST_MODEL", "")  # empty: the default model of the AI that DIGEST_AI picks
    LANG = os.environ.get("DIGEST_LANG", "English")
    COOKIES = os.environ.get("COOKIES_BROWSER") or None
    WHISPER = os.environ.get("WHISPER_MODEL", "large-v3-turbo")
    # shortcut: plain polling, one GitHub call per interval; use ETags if the rate limit ever matters
    try:
        POLL_SECONDS = max(10, int(os.environ.get("DIGEST_POLL_SECONDS", "60")))
    except ValueError:
        log.error("DIGEST_POLL_SECONDS must be a whole number of seconds; using 60")
        POLL_SECONDS = 60


def env_mtime():
    return ENV_FILE.stat().st_mtime if ENV_FILE.exists() else 0


load_settings()
sorter.DIR = ENV_FILE.parent / "sorter"  # its login serves downloads too, also with --url and --once


def now():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def gh(path, *args):
    """GitHub REST call through the gh CLI, which holds the login."""
    out = subprocess.run(["gh", "api", path, *args], capture_output=True, text=True, encoding="utf-8", check=True).stdout
    return json.loads(out) if out.strip() else None


def git(*args):
    return subprocess.run(["git", "-C", str(ROOT), *args], capture_output=True, text=True, check=True).stdout


def labels(issue):
    return {lab["name"] for lab in issue["labels"]}


def set_label(n, add=None, remove=None):
    if add:
        gh(f"repos/{REPO}/issues/{n}/labels", "-f", f"labels[]={add}")
    if remove:
        subprocess.run(["gh", "api", "-X", "DELETE", f"repos/{REPO}/issues/{n}/labels/{remove}"], capture_output=True)


def open_issues():
    items = gh(f"repos/{REPO}/issues?state=open&creator={OWNER}&sort=created&direction=asc&per_page=100")
    return [i for i in items if "pull_request" not in i and not labels(i) & {"failed", "status"}]


STATUS = {"state": "idle"}  # what the worker is doing, for the page: heartbeat issue and the local server
BEAT = threading.Event()  # set: send the heartbeat now, not at the next minute


def set_status(**status):
    STATUS.clear()
    STATUS.update(status, since=now())
    BEAT.set()


def step(text):
    STATUS["step"] = text
    BEAT.set()
    log.info("#%s: %s", STATUS.get("n"), text)


def heartbeat():
    """The page reads this issue to show whether the PC worker is online, and what it's doing."""
    body = json.dumps({"at": now(), **STATUS}, ensure_ascii=False)
    found = gh(f"repos/{REPO}/issues?state=open&labels=status&creator={OWNER}")
    if found:
        gh(f"repos/{REPO}/issues/{found[0]['number']}", "-X", "PATCH", "-f", f"body={body}")
    else:
        gh(f"repos/{REPO}/issues", "-f", "title=Worker status", "-f", f"body={body}", "-f", "labels[]=status")


def beat_forever():
    """Heartbeat every minute, and at once when the status changes, so the page can trust it alone."""
    while True:
        BEAT.clear()
        try:
            heartbeat()
        except Exception as e:  # offline: the page shows "PC offline" until one gets through
            log.warning("Heartbeat failed: %s", e)
        BEAT.wait(60)
        time.sleep(2)  # steps that follow each other closely share one update


def video_text(video, url, work):
    """(transcript, what made it). Whisper first: it's free. Qwen, which is paid, only when Whisper hears no speech."""
    step("Transcribing")
    lines = sources.transcribe(video, WHISPER)
    if lines:
        return lines, f"whisper-{WHISPER}"
    if os.environ.get("DASHSCOPE_API_KEY"):
        step("Watching the video")
    saved = STATE / "qwen" / f"{hashlib.sha1(sources.canonical(url).encode()).hexdigest()[:20]}.json"  # one per video
    lines = qwen.watch(video, work / "qwen", saved)
    return lines, qwen.MODEL if lines else ""


def build_entry(url, note, work, n, added):
    import summarize  # imported late so --help works without an API key

    step("Downloading")
    item = sources.fetch(url, work, COOKIES)
    frames = []
    moments = []
    watched = ""  # what turned the video into text, shown on the page next to the writing AI
    if item.video:
        item.transcript, watched = video_text(item.video, url, work)
        step("Picking frames")
        if item.transcript:
            moments = [{"t": int(m.t), "caption": m.caption} for m in summarize.pick_moments(item, MODEL)]
        elif item.duration:  # no speech: look at evenly spaced frames
            moments = [{"t": int(item.duration * k / 7), "caption": ""} for k in range(1, 7)]
        frames = sources.grab_frames(item.video, [m["t"] for m in moments], work / "frames")
    step("Writing the entry")
    s = summarize.summarize(item, note, frames, MODEL, LANG)
    got = {t for t, _ in frames}
    return {
        "n": n,
        "url": url,
        "source": item.source,
        "author": item.author,
        "duration": item.duration,
        "thumb": item.thumb,
        "note": note,
        "added": added,
        "processed": now(),
        **s.model_dump(),
        "original_title": item.title,
        "posted": item.posted,
        "avatar": item.avatar,
        "watched": watched,  # the AI's title is in DIGEST_LANG; the page shows this one
        "moments": [m for m in moments if m["t"] in got],
    }


def publish(entry, work):
    n = entry["n"]
    frame_dir = DOCS / "entries" / str(n)
    shutil.rmtree(frame_dir, ignore_errors=True)
    if (work / "frames").exists():
        shutil.copytree(work / "frames", frame_dir)
    (DOCS / "entries" / f"{n}.json").write_text(json.dumps(entry, ensure_ascii=False, indent=1), encoding="utf-8")
    with library.GIT_LOCK:  # the page's group edits commit from another thread
        write_index(entry)
        git("add", "docs/data", "docs/entries")
        git("commit", "-m", f"digest #{n}: {entry['title'][:60]}", "--", "docs/data", "docs/entries")
        git("pull", "--rebase", "--autostash")
        git("push")


def write_index(entry):
    """docs/data/index.json: one short row per entry, newest first."""
    path = DOCS / "data" / "index.json"
    rows = json.loads(path.read_text(encoding="utf-8")) if path.exists() else []
    row = {k: entry[k] for k in ("n", "title", "source", "added", "processed", "duration", "key")}
    row["verdict"] = entry["verdict"]["text"]
    row["kind"] = entry["verdict"].get("kind")  # skip / skim / watch, shown in the list
    row["kinds"] = sorted({t["type"] for t in entry["takeaways"]})
    if entry.get("original_title"):
        row["original_title"] = entry["original_title"]
    rows = [r for r in rows if r["n"] != entry["n"]] + [row]
    rows.sort(key=lambda r: r["added"], reverse=True)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(rows, ensure_ascii=False, indent=1), encoding="utf-8")


def comment_body(e):
    lines = [f"**{e['title']}**", "", f"{e['verdict']['text']}", "", e["tldr"], ""]
    for t in e["takeaways"]:
        at = f" ({sources.mmss(t['t'])})" if t["t"] is not None else ""
        lines.append(f"- **{t['type'].title()}**: {t['text']}{at}")
    lines += ["", f"{SITE}#/e/{e['n']}"]
    return "\n".join(lines)


def processed_as(key):
    """Number of the entry that already holds this video or post, or None."""
    path = DOCS / "data" / "index.json"
    rows = json.loads(path.read_text(encoding="utf-8")) if path.exists() else []
    return next((r["n"] for r in rows if r.get("key") == key), None)


def retitle(n, url):
    """Name the issue after the video or post; it keeps the link as its title if none can be read."""
    title = " ".join(sources.title_of(url, COOKIES).split())[:200]
    if title:
        gh(f"repos/{REPO}/issues/{n}", "-X", "PATCH", "-f", f"title={title}")


def retitle_then_wake(n, url):
    try:
        retitle(n, url)
    except Exception as e:
        log.info("#%s not renamed: %s", n, e)
    WAKE.set()


WAKE = threading.Event()  # set: check for issues now, not at the next poll


def add_link(body):
    """Add from the page: open the issue here, so the page needs no GitHub login."""
    url, note = str(body.get("url", "")).strip(), str(body.get("note", "")).strip()
    title = str(body.get("title", "")).strip()[:200]  # known already (the sorter's videos): no lookup
    if not re.fullmatch(r"https?://\S{3,2000}", url) or len(note) > 5000:
        raise ValueError("Not a link")
    dup = processed_as(sources.canonical(url))
    if dup:
        return {"dup": dup}
    issue = gh(f"repos/{REPO}/issues", "-f", f"title={title or url}", "-f", f"body={url}\n\n{note}".strip())
    log.info("Added #%s from the page: %s", issue["number"], url)
    if title:
        WAKE.set()
    else:
        threading.Thread(target=retitle_then_wake, args=(issue["number"], url), daemon=True).start()
    return {"n": issue["number"]}


def waiting():
    """Issue numbers of the owner's open links, failed ones included."""
    items = gh(f"repos/{REPO}/issues?state=open&creator={OWNER}&per_page=100")
    return {i["number"] for i in items if "pull_request" not in i and "status" not in labels(i)}


def retry(body):
    """Try a failed link again from the page."""
    if sorter.login["state"] in ("waiting", "reading"):  # its cookies are read once the window closes
        raise ValueError("Close the login window first, then try again.")
    n = int(body.get("n", 0))
    if n not in waiting():
        raise ValueError(f"#{n} isn't waiting in the queue")
    for old in ("failed", "retried"):
        set_label(n, remove=old)
    WAKE.set()
    return {"n": n}


def cancel(body):
    """Take a link out of the queue from the page, before the worker starts on it."""
    n = int(body.get("n", 0))
    if n not in waiting():
        raise ValueError(f"#{n} isn't waiting in the queue")
    if STATUS.get("n") == n:
        raise ValueError("Your PC is already working on this one.")
    gh(f"repos/{REPO}/issues/{n}", "-X", "PATCH", "-f", "state=closed", "-f", "state_reason=not_planned")
    log.info("#%s cancelled from the page", n)
    return {"n": n}


def shelve_issues():
    """Things sent to the Shelf from other devices: issues in its private repo, one link or a whole pasted pile each.
    On their own thread, so they never wait behind a video the worker is watching."""
    for i in gh(f"repos/{shelf.repo()}/issues?state=open&creator={OWNER}&per_page=100"):
        links = shelf.parse(i.get("body") or i["title"])
        if len(links) == 1 and not links[0].get("title") and not sources.find_url(i["title"]):
            links[0]["title"] = i["title"]
        log.info("shelf-data #%s: %s", i["number"], shelf.add_pile(links))  # a broken link stays readable in the closed issue
        gh(f"repos/{shelf.repo()}/issues/{i['number']}", "-X", "PATCH", "-f", "state=closed")


def shelve_forever():
    started = False
    while True:
        try:
            shelf.setup()
            if not started:  # what a shutdown left half done
                started = True
                shelf.look_soon()
                library.schedule_push(shelf.push)
            shelve_issues()
        except Exception as e:  # network down: the issues stay open for the next try
            log.error("Shelf check failed: %s", e)
        time.sleep(POLL_SECONDS)


AIS = ("codex", "claude")


def reprocess(body):
    """Rebuild entries from the page: reopen their issues, optionally with another AI (label ai:codex / ai:claude)."""
    ns = library.numbers(body.get("ns", []))
    ai = body.get("ai") or ""
    if not ns or ai not in ("", *AIS):
        raise ValueError("Pick entries to reprocess")
    for n in ns:
        for old in ("failed", "retried", *[f"ai:{a}" for a in AIS if a != ai]):
            set_label(n, remove=old)
        if ai:
            set_label(n, add=f"ai:{ai}")
        gh(f"repos/{REPO}/issues/{n}", "-X", "PATCH", "-f", "state=open")
    log.info("Reprocessing %s with %s", ns, ai or "the default AI")
    WAKE.set()
    return {"ns": ns}


def process(issue):
    try:
        set_status(state="processing", n=issue["number"], step="Starting")
        process_issue(issue)
    finally:
        set_status(state="idle")


def process_issue(issue):
    n = issue["number"]
    body = issue.get("body") or ""
    url = sources.find_url(issue["title"]) or sources.find_url(body)
    work = STATE / "work" / str(n)
    try:
        if not url:
            raise RuntimeError("No link found in the issue")
        note = body.replace(url, "").strip()
        log.info("#%s: %s", n, url)
        key = sources.canonical(sources.resolve(url))
        dup = processed_as(key)
        if dup not in (None, n):
            log.info("#%s is already in the digest as #%s", n, dup)
            gh(f"repos/{REPO}/issues/{n}/comments", "-f", f"body=Already in the digest as #{dup}: {SITE}#/e/{dup}")
            set_label(n, add="duplicate")
            gh(f"repos/{REPO}/issues/{n}", "-X", "PATCH", "-f", "state=closed", "-f", "state_reason=not_planned")
            return
        set_label(n, add="processing")
        if sources.find_url(issue["title"]):  # opened on GitHub with the link as its title
            retitle_then_wake(n, url)
        shutil.rmtree(work, ignore_errors=True)
        import summarize

        ai = next((a for a in AIS if f"ai:{a}" in labels(issue)), "") or summarize.default_ai()
        reset = summarize.AI.set(ai)
        try:
            entry = build_entry(url, note, work, n, issue["created_at"])
        finally:
            summarize.AI.reset(reset)
        entry["key"] = key
        # which AI wrote it, so the page can show what a Reprocess would change
        entry["ai"] = ai
        entry["model"] = (MODEL if ai == summarize.default_ai() else "") or (summarize.CLAUDE_MODEL if ai == "claude" else "")
        step("Publishing")
        publish(entry, work)
        gh(f"repos/{REPO}/issues/{n}/comments", "-f", f"body={comment_body(entry)}")
        gh(f"repos/{REPO}/issues/{n}", "-X", "PATCH", "-f", "state=closed", "-f", "state_reason=completed")
        set_label(n, remove="processing")
        shutil.rmtree(work, ignore_errors=True)
        log.info("#%s done: %s", n, entry["title"])
    except Exception as e:
        log.error("#%s failed: %s\n%s", n, e, traceback.format_exc())
        msg = str(e).strip().splitlines()[0][:300] if str(e).strip() else type(e).__name__
        set_label(n, remove="processing")
        if url and "retried" not in labels(issue):
            # One automatic retry on the next check: most failures are a connection dropped by sleep or a network blip.
            log.info("#%s will retry once", n)
            set_label(n, add="retried")
            return
        set_label(n, add="failed")
        gh(f"repos/{REPO}/issues/{n}/comments", "-f", f"body=Failed twice: {msg}\n\nRemove the `failed` label to try again.")


def setup_logging():
    STATE.mkdir(parents=True, exist_ok=True)
    ENV_FILE.parent.mkdir(parents=True, exist_ok=True)
    # Next to the settings file, outside AppData: apps installed as packages see a private copy of AppData.
    handlers = [logging.FileHandler(ENV_FILE.parent / "worker.log", encoding="utf-8")]
    if sys.stderr:  # pythonw has no console
        handlers.append(logging.StreamHandler())
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s", handlers=handlers)


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--once", action="store_true", help="process open issues once, then exit")
    p.add_argument("--url", help="try one link locally and print the entry")
    p.add_argument("--note", default="", help="note to go with --url")
    args = p.parse_args()
    setup_logging()

    if args.url:
        work = STATE / "dry"
        shutil.rmtree(work, ignore_errors=True)
        entry = build_entry(args.url, args.note, work, 0, now())
        (work / "entry.json").write_text(json.dumps(entry, ensure_ascii=False, indent=1), encoding="utf-8")
        print(json.dumps(entry, ensure_ascii=False, indent=1))
        print(f"\nSaved to {work}")
        return

    try:  # one worker at a time, or two would process the same issue
        lock = socket.socket()
        lock.bind(("127.0.0.1", 47391))
    except OSError:
        log.info("Another worker is already running.")
        return

    for name, color in (("processing", "5c9783"), ("failed", "f08d80"), ("retried", "b78660"), ("status", "aa9d8d"), ("duplicate", "aa9d8d"), ("ai:codex", "aa9d8d"), ("ai:claude", "aa9d8d")):
        subprocess.run(["gh", "label", "create", name, "--color", color, "--force", "-R", REPO], capture_output=True)
    log.info("Worker started for %s (settings: %s, every %ss)", REPO, ENV_FILE, POLL_SECONDS)
    library.WAITING = waiting
    threading.Thread(target=beat_forever, daemon=True).start()
    threading.Thread(target=shelve_forever, daemon=True).start()
    threading.Thread(target=sorter.serve, args=(ENV_FILE.parent, lambda: {"at": now(), **STATUS}, {"link": add_link, "reprocess": reprocess, "retry": retry, "cancel": cancel, "login": sorter.site_login}), daemon=True).start()
    seen = env_mtime()
    while True:
        if env_mtime() != seen:
            seen = env_mtime()
            load_settings()
            log.info("Settings reloaded (every %ss)", POLL_SECONDS)
        try:
            for issue in open_issues():
                if gh(f"repos/{REPO}/issues/{issue['number']}")["state"] == "open":  # not cancelled since the list was read
                    process(issue)
        except Exception as e:  # network down, gh logged out: keep trying
            log.error("Loop error: %s", e)
        if args.once:
            break
        WAKE.wait(POLL_SECONDS)
        WAKE.clear()


if __name__ == "__main__":
    main()
