# Digest

Three pages, side by side in the top bar:

- **Digest** (https://lubolin.github.io/digest/): paste links to posts and videos (YouTube, Bilibili, X, Xiaohongshu, any web page).
  A worker on my PC downloads each one, has Whisper transcribe the video (or Qwen Omni watch it, if it has no speech), looks at key frames, and writes
  a short entry: verdict, TL;DR, takeaways, tools, quotes.
- **Shelf** (https://lubolin.github.io/shelf/ → `/digest/shelf/`): things kept to look at again: links, searches, text, pictures. Private. No AI.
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
If Bilibili or Xiaohongshu may want your login, the failed link shows **Log in to Bilibili** (on the PC): log in, then
**Try again**. Downloads from these two sites use the same login as [Sort](#sort).

All settings live in one `.env` file outside the repo, named by the `DIGEST_ENV` user variable
(default `%USERPROFILE%\.digest.env`). On my PC that's `W:\Digest\.env`, which lists every setting with
its default; empty values use the default. The running worker reloads the file when it's saved.

```
DASHSCOPE_API_KEY=      # Qwen Omni watches videos without speech (~$0.17/hour of video, intl price); empty: off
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

The page is `docs/shelf/`; the data is private. It lives in its own private repo, `shelf-data` (`shelf.json`, and `pics/`:
thumbnails 320 px wide, pasted pictures up to 1600 px), cloned by the worker to `~/.digest/shelf` and pushed half a minute
after a change. The public page holds no data: on the PC it asks the worker, on other devices it reads GitHub with the
token saved there ("Set up token": a fine-grained token for `digest` and `shelf-data`, Issues read and write, Contents
read). Without a token it says the Shelf is private. To set up from scratch, make an empty private repo of that name with
one commit.

What it holds: links (thumbnail and title), web searches (shown as their words), text, and pictures. Ways in:

- **On the PC:** paste anywhere on the page, drop a link or picture on it, or use the Add box. Also **Add to Shelf** on a
  Digest entry and **Send to the Shelf** in Sort.
- **Other devices:** the Shelf's Add box, or **Add to Shelf** in the Digest's add sheet (also what sharing to the installed
  app opens). These open an issue in `shelf-data`; the worker adds it within a minute of the PC being on. Links and text
  only: pictures need the PC.
- **A pile**, e.g. all of a phone's tabs: paste the whole list, one link per line. Titles are read from the line above a
  link, from before it, or from `[title](link)`. Titles that are links
  themselves (copied from an email or Notes) work too. Other lines become text bubbles, or searches if they end in "- Google Search". A paste with no link in it is one text.

Double-click a bubble to open it in a new tab. **Edit** (or F2) changes its words in place; a search then looks for the new words.
Double-click a group's name (or F2) to rename it the same way.

On a wide screen, clicking a link shows its page in a **Preview** on the right (the button turns it off). Sites that refuse to be
shown inside another page, such as GitHub and Steam, appear as a still copy that the worker fetches, so only on the PC.

**Auto-sort** (on the PC) asks the AI that writes the Digest to put what is Unsorted into your groups, or into new ones it
suggests; it leaves out what it can't place. Its choices have a bright border: drag any elsewhere, rename or delete a new group, then **Confirm** to save them or **Cancel** to put them all back.

Removed bubbles go to the **Bin** in the bottom left corner (on the PC only): drag them onto it. Click it to **Put back** what
you want to keep after all; **Clear bin** deletes the rest, with its pictures. The history of `shelf-data` still has them.

Everything is saved at once; titles and thumbnails are looked up afterwards, one page a second per site. A site that refuses
leaves the bubble with a name made from its address.

The page is a space: drag empty space (one finger on a phone) to move around, scroll or pinch to zoom, **Fit** (or `0`)
to see everything. Each group is a circle of bubbles, newest in the middle; **Unsorted** is one more circle. Circles
push each other apart as they fill. Click a bubble for its details (**Open**, **Digest it**, **Remove** with Undo);
double-click opens the link. On the PC, drag a bubble into another circle to move it there, or onto empty space to take it
out of its group, and drag a circle by its name to move it (saved in `places`), or onto another group to merge it into that one
(with Undo). To move or remove many: **Select** (or hold
Shift) and drag a box around them, Shift+click adds or drops one, then drag any of them. Removed bubbles stay in the file,
marked `gone`, and come back with their groups if added again. Bubbles already digested link to their entry.

## Sort

A page on this PC for clearing out a YouTube or Bilibili list: one video at a time, keys
`1` Remove, `2` Keep, `3` To Digest, `4` To Shelf, `5` Later (back of the queue), `Z` Undo. The worker serves it at
http://localhost:8790/sort/; alone: `.venv\Scripts\python worker\sorter.py`.

Sorting is saved as you go in `sorter\` next to the `.env` file. Nothing leaves until a button on the review screen:
**Send to the Digest**, **Send to the Shelf** and **Remove**, each on its own. Sent videos move to Remove, listed there
as **Already sent** (untick "After sending, mark the videos for removal" to keep them); YouTube changes only with Remove. The list is backed up to
`sorter\backups\` first, and links sent to the Digest also go to `sorter\exports\`. A link sent to the Digest can be
cancelled from its waiting page until the worker starts on it. Kept videos stay sorted, so **Check for new** (or loading
the link again) shows only new ones. **Sort again** on the review screen puts any video back, kept ones too.
A list with nothing left to sort, send or remove folds under **Finished**.
Watch Later, private playlists and removing need your YouTube login. Opened in Firefox, Sort uses
Firefox's own login (newest profile), copied fresh to `sorter\cookies.txt` before each YouTube call;
**Log in to YouTube** opens a login popup there if you're logged out. Chrome and Edge encrypt their
cookies on Windows, so in those the button opens a separate Chrome window with a profile of its own
(`sorter\browser\`): log in, close it, and Sort copies that login. `COOKIES_FILE` still wins.
Removing uses YouTube's internal API with those cookies, as the YouTube page itself does.

## Adding a source

Add a row to `SOURCES` in `worker/sources.py` and `docs/app.js`. If yt-dlp and the web-page fallback
can't read it, add a fetch branch in `sources.fetch()`.
