"""Groups and archive for the Digest page. The page edits them on this PC through the local server.

docs/data/library.json: {"groups": [{"id", "name", "entries": [n], "digested": [n], "digestedAt"}], "archived": [n]}
docs/data/groups/<id>.json: the group digest the AI wrote from the group's entries.
Changes are written at once and pushed after a quiet half minute, so a burst of drags makes one commit.
"""
import json
import logging
import os
import re
import subprocess
import threading
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DOCS = ROOT / "docs"
LIB = DOCS / "data" / "library.json"
GROUPS = DOCS / "data" / "groups"
PUSH_AFTER = 30
GIT_LOCK = threading.Lock()  # the worker's own commits take it too
EDIT_LOCK = threading.Lock()  # AI jobs finish on their own threads
jobs = {}  # "digest:<id>" / "suggest": {"state": running|done|error, "message", "result", "at"}
log = logging.getLogger("digest.library")
_timers = {}  # push function -> its timer


def now():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def read():
    return json.loads(LIB.read_text(encoding="utf-8")) if LIB.exists() else {"groups": [], "archived": []}


def write(lib):
    LIB.parent.mkdir(parents=True, exist_ok=True)
    LIB.write_text(json.dumps(lib, ensure_ascii=False, indent=1), encoding="utf-8")
    schedule_push()


def entry_numbers():
    path = DOCS / "data" / "index.json"
    return {r["n"] for r in json.loads(path.read_text(encoding="utf-8"))} if path.exists() else set()


def entry(n):
    return json.loads((DOCS / "entries" / f"{n}.json").read_text(encoding="utf-8"))


def find(lib, gid):
    g = next((g for g in lib["groups"] if g["id"] == gid), None)
    if not g:
        raise ValueError("That group doesn't exist any more.")
    return g


def clean_name(name):
    name = " ".join(str(name or "").split())[:40]
    if not name:
        raise ValueError("Give the group a name.")
    return name


WAITING = lambda: set()  # issue numbers of links still in the queue; the worker sets this


def numbers(values, waiting=False):
    """Entry numbers from the page: whole numbers of entries that exist (the page is not trusted to know).
    waiting: links still in the queue count too; a group keeps them, and they become entries with the same number."""
    known = entry_numbers()
    if waiting and any(str(v).isdigit() and int(v) not in known for v in values):
        known |= WAITING()  # a GitHub call, so only when a number isn't an entry yet
    return sorted({int(v) for v in values if str(v).isdigit() and int(v) in known})


# --- Edits from the page; each returns the new state ---

def state():
    return {**read(), "jobs": jobs}


def post(action, body):
    with EDIT_LOCK:
        lib = read()
        if action == "create":
            name = clean_name(body.get("name"))
            if any(g["name"].lower() == name.lower() for g in lib["groups"]):
                raise ValueError(f"There's already a group called {name}.")
            gid = max((g["id"] for g in lib["groups"]), default=0) + 1
            lib["groups"].append({"id": gid, "name": name, "entries": numbers(body.get("entries", []), waiting=True), "digested": [], "digestedAt": None})
        elif action == "rename":
            find(lib, body.get("id"))["name"] = clean_name(body.get("name"))
        elif action == "delete":
            lib["groups"] = [g for g in lib["groups"] if g["id"] != body.get("id")]
            (GROUPS / f"{body.get('id')}.json").unlink(missing_ok=True)
        elif action == "add":
            g = find(lib, body.get("id"))
            g["entries"] = sorted(set(g["entries"]) | set(numbers(body.get("entries", []), waiting=True)))
        elif action == "remove":
            g = find(lib, body.get("id"))
            drop = {str(n) for n in body.get("ns") or [body.get("n")]}
            g["entries"] = [n for n in g["entries"] if str(n) not in drop]
        elif action == "archive":
            n = numbers(body.get("ns") or [body.get("n")])
            on = set(lib["archived"]) | set(n) if body.get("on") else set(lib["archived"]) - set(n)
            lib["archived"] = sorted(on)
        elif action == "digest":
            gid = find(lib, body.get("id"))["id"]
            start(f"digest:{gid}", digest_group, gid)
            return state()
        elif action == "suggest":
            start("suggest", suggest, [str(s) for s in body.get("skip", [])][:20])
            return state()
        else:
            raise ValueError(f"Unknown action: {action}")
        write(lib)
        return state()


def group_digest(gid):
    path = GROUPS / f"{gid}.json"
    return json.loads(path.read_text(encoding="utf-8")) if path.exists() else None


# --- AI jobs: a minute or two each, so they run on their own thread and the page polls ---

def start(key, fn, *args):
    if jobs.get(key, {}).get("state") == "running":
        return

    def run():
        try:
            jobs[key] = {"state": "done", "result": fn(*args), "at": now()}
        except Exception as e:
            log.exception("%s failed", key)
            jobs[key] = {"state": "error", "message": str(e).strip().splitlines()[0][:300] if str(e).strip() else type(e).__name__, "at": now()}

    jobs[key] = {"state": "running", "at": now()}
    threading.Thread(target=run, daemon=True).start()


def brief(e, full):
    """One entry as the AI sees it: title, verdict and TL;DR, plus takeaways and mentions when full."""
    lines = [f"#{e['n']}: {e['title']}", f"Verdict: {e['verdict']['text']}", f"TL;DR: {e['tldr']}"]
    if e.get("tags"):
        lines.append("Tags: " + ", ".join(e["tags"]))
    if full:
        lines += [f"- {t['type']}: {t['text']}" for t in e["takeaways"]]
        lines += [f"- {m.get('kind', 'tool')}: {m['name']}: {m['what']}" for m in e.get("mentions", e.get("tools", []))]  # tools: entries before Dec 2026
    return "\n".join(lines)


def digest_group(gid):
    import summarize  # late: pulls in the AI CLIs only when a job runs

    g = find(read(), gid)
    members = [n for n in g["entries"] if (DOCS / "entries" / f"{n}.json").exists()]
    if not members:
        raise RuntimeError("This group has no entries yet.")
    text = "\n\n".join(brief(entry(n), full=True) for n in members)
    result = summarize.group_digest(g["name"], text, os.environ.get("DIGEST_MODEL", ""), os.environ.get("DIGEST_LANG", "English"))
    out = result.model_dump()
    for section in out["sections"]:  # only cite entries that are in the group
        for p in section["points"]:
            p["entries"] = [n for n in p["entries"] if n in members]
            p["text"] = re.sub(r"\s*\(#\d+(?:,\s*#?\d+)*\)", "", p["text"])  # the page shows the sources as links
    for m in out["mentions"]:
        m["entries"] = [n for n in m["entries"] if n in members]
    GROUPS.mkdir(parents=True, exist_ok=True)
    (GROUPS / f"{gid}.json").write_text(json.dumps({"id": gid, "name": g["name"], "entries": members, "at": now(), **out},
                                                   ensure_ascii=False, indent=1), encoding="utf-8")
    with EDIT_LOCK:
        lib = read()
        g = find(lib, gid)
        g["digested"], g["digestedAt"] = members, now()
        write(lib)
    log.info("Group digest written: %s (%s entries)", g["name"], len(members))
    return {"id": gid}


def suggest(skip):
    import summarize

    lib = read()
    grouped = {n for g in lib["groups"] for n in g["entries"]}
    loose = [n for n in sorted(entry_numbers()) if n not in grouped and (DOCS / "entries" / f"{n}.json").exists()]
    if len(loose) < 2:
        raise RuntimeError("Fewer than 2 entries are outside groups.")
    text = "\n\n".join(brief(entry(n), full=False) for n in loose)
    s = summarize.suggest_group(text, [g["name"] for g in lib["groups"]], skip, os.environ.get("DIGEST_MODEL", ""))
    out = s.model_dump()
    out["entries"] = [n for n in out["entries"] if n in loose]
    if len(out["entries"]) < 2:
        raise RuntimeError("No group of 2 or more entries stood out. Try again later, with more entries.")
    return out


# --- Publishing ---

def git(*args, check=True, at=ROOT):
    return subprocess.run(["git", "-C", str(at), *args], capture_output=True, text=True, check=check)


def push():
    """Commit library.json and group digests, if changed, and push."""
    with GIT_LOCK:
        try:
            git("add", "-A", "docs/data")
            if git("diff", "--cached", "--quiet", check=False).returncode == 0:
                return
            git("commit", "-m", "library: groups and archive", "--", "docs/data")
            git("pull", "--rebase", "--autostash")
            git("push")
            log.info("Library pushed")
        except subprocess.CalledProcessError as e:
            log.error("Library push failed (tries again on the next change): %s", (e.stderr or e.stdout or "").strip()[:300])


def schedule_push(fn=push):
    """fn: push, or the Shelf's own (another repo)."""
    if fn in _timers:
        _timers[fn].cancel()
    _timers[fn] = threading.Timer(PUSH_AFTER, fn)
    _timers[fn].daemon = True
    _timers[fn].start()
