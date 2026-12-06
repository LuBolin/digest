# Digest

Paste links to posts and videos (YouTube, Bilibili, X, Xiaohongshu, any web page). A worker on my PC
downloads each one, has Qwen Omni watch the video (or Whisper transcribe it), looks at key frames, and writes a short entry: verdict, TL;DR,
takeaways, tools, quotes. Entries show at https://lubolin.github.io/digest/.

- **Inbox:** GitHub issues in this repo. Each open issue opened by the owner holds one link.
- **Page:** `docs/` (GitHub Pages, deploy from `main` / `docs`). Add `?owner` to the URL once per device to show the Add button.
- **Worker:** `worker/digest.py`. Runs on the PC, checks for open issues every minute, commits entries to `docs/`, closes the issue.

## Setup

```powershell
python -m venv .venv
.venv\Scripts\python -m pip install -r requirements.txt
```

Claude runs through the Claude Code CLI on this PC, on your Claude subscription. Sign it in once:

```powershell
claude auth login
```

Settings live in `%USERPROFILE%\.digest.env`, outside the repo:

```
DIGEST_REPO=LuBolin/digest
# Optional
DASHSCOPE_API_KEY=sk-...               # Qwen Omni watches videos (~$0.08/hour of video); without it, local Whisper
QWEN_BASE_URL=https://dashscope-intl.aliyuncs.com/compatible-mode/v1   # your Model Studio region's compatible-mode URL
COOKIES_FILE=C:\path\to\cookies.txt   # Netscape cookies.txt for Bilibili / Xiaohongshu logins
COOKIES_BROWSER=firefox                # or read cookies from a browser (Chrome on Windows doesn't work)
DIGEST_MODEL=claude-opus-5-5
CLAUDE_BIN=C:\path\to\claude.exe       # default: claude.exe on PATH, else the copy bundled with the desktop app
DIGEST_LANG=English
WHISPER_MODEL=large-v3-turbo
```

GitHub access comes from the `gh` CLI login. Logs: `%LOCALAPPDATA%\digest\worker.log`.

## Run

```powershell
.venv\Scripts\python worker\digest.py --url https://youtu.be/...   # try one link, no GitHub
.venv\Scripts\python worker\digest.py --once                      # process open issues once
.venv\Scripts\python worker\digest.py                             # keep running
.venv\Scripts\python worker\test_digest.py                        # tests
```

## Adding a source

Add a row to `SOURCES` in `worker/sources.py` and `docs/app.js`. If yt-dlp and the web-page fallback
can't read it, add a fetch branch in `sources.fetch()`.
