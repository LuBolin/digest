# Digest

Three pages, side by side in the top bar:

- **Digest** (https://lubolin.github.io/digest/): paste links to posts and videos (YouTube, Bilibili, X, Xiaohongshu, any web page).
  A worker on my PC downloads each one, has Qwen Omni watch the video (or Whisper transcribe it), looks at key frames, and writes
  a short entry: verdict, TL;DR, takeaways, tools, quotes.
- **Shelf** (https://lubolin.github.io/shelf/ → `/digest/shelf/`): links kept to look at again, each a thumbnail and a title. No AI.
- **Sort** (https://lubolin.github.io/sort/ → the worker on this PC): clear out a YouTube or Bilibili list into the other two.

The short addresses are redirect pages in the `lubolin.github.io` repo (`public/shelf/`, `public/sort/`).

- **Inbox:** GitHub issues in this repo. Each open issue opened by the owner holds one link. The worker renames each issue to the video or post title.
- **Page:** `docs/` (GitHub Pages, deploy from `main` / `docs`). Click "Owner mode" once per device to show the Add button. Add opens the issue directly if the device has a token ("Set up token": a fine-grained token for this repo with Issues read and write, saved in that browser only). Without one, the worker opens it on the PC, and other devices get GitHub's new-issue form.
- **Worker:** `worker/digest.py`. Runs on the PC at login, checks for open issues every minute (configurable), commits entries to `docs/`, closes the issue.

## Setup

```powershell
python -m venv .venv
.venv\Scripts\python -m pip install -r requirements.txt
```

Entries are written through a CLI on this PC, on your subscription: the Codex CLI (ChatGPT) by default,
or the Claude Code CLI with `DIGEST_AI=claude`. Both run with every tool off. Sign in once:

```powershell
codex login          # default
claude auth login    # only for DIGEST_AI=claude
```

A failed link is retried once on the next check; a second failure labels it `failed`.

All settings live in one `.env` file outside the repo, named by the `DIGEST_ENV` user variable
(default `%USERPROFILE%\.digest.env`). On my PC that's `W:\Digest\.env`, which lists every setting with
its default; empty values use the default. The running worker reloads the file when it's saved.

```
DASHSCOPE_API_KEY=      # Qwen Omni watches videos (~$0.17/hour of video, intl price); empty: local Whisper
QWEN_BASE_URL=          # empty: Singapore; mainland keys (bailian.console.aliyun.com): https://dashscope.aliyuncs.com/compatible-mode/v1
DIGEST_POLL_SECONDS=60  # seconds between checks for new links (min 10)
DIGEST_REPO=LuBolin/digest
DIGEST_AI=codex         # codex (ChatGPT) or claude
DIGEST_MODEL=           # codex: the Codex CLI's default; claude: claude-opus-5-5
DIGEST_LANG=            # English
DIGEST_READER=          # who the entries are for, e.g. "a board game designer"; empty: games, board games, research, ideas
CODEX_BIN=              # codex on PATH
CLAUDE_BIN=             # claude.exe on PATH, else the copy bundled with the desktop app
COOKIES_FILE=           # Netscape cookies.txt for Bilibili / Xiaohongshu logins
COOKIES_BROWSER=        # or read cookies from a browser, e.g. firefox (Chrome on Windows doesn't work)
WHISPER_MODEL=          # large-v3-turbo
```

GitHub access comes from the `gh` CLI login. The log is `worker.log`, next to the `.env` file.

The worker starts at login through the Task Scheduler task **Digest worker**
(`.venv\Scripts\pythonw.exe worker\digest.py`, no window):

```powershell
Start-ScheduledTask "Digest worker"   # start now
Stop-ScheduledTask "Digest worker"    # stop
```

## Run

```powershell
.venv\Scripts\python worker\digest.py --url https://youtu.be/...   # try one link, no GitHub
.venv\Scripts\python worker\digest.py --once                      # process open issues once
.venv\Scripts\python worker\digest.py                             # keep running
.venv\Scripts\python worker\test_digest.py                        # tests
```

## Groups and archive

On the PC, with the worker running, the page edits groups and the archive through the worker:
drag an entry onto a group (or **New group**) in the sidebar, or use **Add to group…** on the entry;
`E` archives the open entry (hidden from the list, kept in its groups and under **Archived**).
A group's page has **Write digest**: the AI merges its entries' takeaways into one digest, with
numbered links back to the entries. **Suggest group** asks the AI for a new group from the entries in
no group. Saved to `docs/data/library.json` and `docs/data/groups/`, pushed after a quiet half minute;
phones read them from the site.

**Select** (top of the list) picks several entries for one action: add or move to a group, remove from
the group on screen, archive, or reprocess. **Reprocess…** (also on each entry) reopens the entry's
issue, with the default AI, Codex or Claude (label `ai:codex` / `ai:claude`), and the new version
replaces the old one. Each entry shows which AI wrote it.

Browsers that block a public page from reaching `localhost` get an **Edit on this PC** link to
http://localhost:8790/digest/, the same page served by the worker from this PC's copy.

## Shelf

`docs/shelf/`, data in `docs/data/shelf.json`, thumbnails copied to `docs/data/shelf/` (320 px wide, about 15 KB each:
platform links expire, and Bilibili's images refuse to show on other sites). Ways in:

- **On the PC:** the Shelf page's Add box, **Add to Shelf** on a Digest entry, or **Send to the Shelf** in Sort. The worker
  looks up the title and thumbnail in the background (seconds; the page shows "Adding…").
- **Other devices:** the Shelf page's Add box, or **Add to Shelf** in the Digest's add sheet (also what sharing to the
  installed app opens). These open a GitHub issue labelled `shelf`; the worker adds it within a minute of the PC being on,
  on its own thread, so it never waits behind a video being watched.

The page is a space: drag empty space (one finger on a phone) to move around, scroll or pinch to zoom, **Fit** (or `0`)
to see everything. Each group is a circle of bubbles, newest in the middle; **Not in a group** is one more circle.
Click a bubble for its details (**Open**, **Digest it**, **Remove** with Undo); double-click opens the link.
On the PC, drag a bubble into another circle to move it there, or onto empty space to take it out of its group, and drag a
circle by its name to move it (saved in `places`). Removed bubbles stay in the file, marked `gone`, and come back with their
groups if added again. Bubbles already digested link to their entry.

## Sort

A page on this PC for clearing out a YouTube or Bilibili list: one video at a time, keys
`1` Remove, `2` Keep, `3` To Digest, `4` To Shelf, `5` Later (back of the queue), `Z` Undo. The worker serves it at
http://localhost:8790/sort/; alone: `.venv\Scripts\python worker\sorter.py`.

Sorting is saved as you go in `sorter\` next to the `.env` file. Nothing leaves until a button on the review screen:
**Send to the Digest**, **Send to the Shelf** and **Remove**, each on its own. Sent videos become Remove (untick
"After sending, mark videos Remove" to keep them); YouTube changes only with Remove. The list is backed up to
`sorter\backups\` first, and links sent to the Digest also go to `sorter\exports\`. A link sent to the Digest can be
cancelled from its waiting page until the worker starts on it. Kept videos stay sorted, so loading the playlist again shows only new ones.
Watch Later, private playlists and removing need your YouTube login. Opened in Firefox, Sort uses
Firefox's own login (newest profile), copied fresh to `sorter\cookies.txt` before each YouTube call;
**Log in to YouTube** opens a login popup there if you're logged out. Chrome and Edge encrypt their
cookies on Windows, so in those the button opens a separate Chrome window with a profile of its own
(`sorter\browser\`): log in, close it, and Sort copies that login. `COOKIES_FILE` still wins.
Removing uses YouTube's internal API with those cookies, as the YouTube page itself does.

## Adding a source

Add a row to `SOURCES` in `worker/sources.py` and `docs/app.js`. If yt-dlp and the web-page fallback
can't read it, add a fetch branch in `sources.fetch()`.
