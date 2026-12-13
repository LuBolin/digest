// Digest page: reads processed entries from data/ and entries/, and open issues (the inbox) from GitHub.
const REPO = "LuBolin/digest";
const OWNER = REPO.split("/")[0];
// Same table as worker/sources.py: [code, label, pattern]. First match wins.
const SOURCES = [
  ["SHORTS", "YouTube Shorts", /youtube\.com\/shorts\//i],
  ["YT", "YouTube", /youtube\.com\/(watch|live)|youtu\.be\//i],
  ["BILI", "Bilibili", /bilibili\.com|b23\.tv/i],
  ["X", "X", /(x|twitter)\.com\/\w+\/status\/\d+/i],
  ["XHS", "Xiaohongshu", /xiaohongshu\.com|xhslink\.com/i],
  ["WEB", "Web", /./],
];
const label = (code) => (SOURCES.find((s) => s[0] === code) || [, code])[1];
const detect = (url) => SOURCES.find((s) => s[2].test(url))[0];
// Always the video's, page's or post's own title (Chinese stays Chinese), not the AI's translation.
function named(x) {
  if (x?.original_title) x.title = x.original_title;
  return x;
}
const findUrl = (t) => ((t || "").match(/https?:\/\/[^\s<>"'，。）】]+/) || [""])[0].replace(/[.,;!?)]+$/, "") || null;
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const safeUrl = (u) => (/^https?:\/\//i.test(u || "") ? u : "#");
const mmss = (t) => {
  t = Math.floor(t || 0);
  const p = (n) => String(n).padStart(2, "0");
  return t >= 3600 ? `${Math.floor(t / 3600)}:${p(Math.floor((t % 3600) / 60))}:${p(t % 60)}` : `${p(Math.floor(t / 60))}:${p(t % 60)}`;
};
const hhmm = (iso) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
const dayLabel = (iso) => {
  const d = new Date(iso), today = new Date();
  const days = Math.round((new Date(today.toDateString()) - new Date(d.toDateString())) / 864e5);
  return days === 0 ? "Today" : days === 1 ? "Yesterday" : d.toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" });
};
const shortDate = (iso) => {
  const d = new Date(iso);
  return d.toLocaleDateString([], { day: "numeric", month: "short", ...(d.getFullYear() === new Date().getFullYear() ? {} : { year: "numeric" }) });
};
// Link to the original at a time, where the site supports it.
function atTime(url, source, t) {
  if (t == null) return url;
  t = Math.floor(t);
  try {
    const u = new URL(url);
    if (source === "SHORTS") return `https://www.youtube.com/watch?v=${u.pathname.split("/").pop()}&t=${t}s`;
    if (source === "YT" || source === "BILI") { u.searchParams.set("t", source === "YT" ? `${t}s` : t); return u.toString(); }
  } catch {}
  return url;
}

const KIND = { watch: "Watch", skim: "Skim", skip: "Skip" };
const svg = (d, extra = "") => `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true" ${extra}>${d}</svg>`;
const ICON = {
  play: svg('<path d="M8 5.5v13l10-6.5z" fill="currentColor" stroke="none"/>'),
  arrow: svg('<path d="M5 12h14M13 6l6 6-6 6"/>'),
  out: svg('<path d="M14 5h5v5M19 5l-8 8M18 14v5H5V6h5"/>'),
  plus: svg('<path d="M12 5v14M5 12h14"/>'),
  spark: svg('<path d="M12 4l1.6 4.8L18.5 10l-4.9 1.4L12 16l-1.6-4.6L5.5 10l4.9-1.2z"/><path d="M18 16v4M16 18h4"/>'),
  check: svg('<rect x="4" y="4" width="16" height="16" rx="4"/><path d="M8.5 12.5l2.5 2.5 4.5-5"/>'),
};
const $ = (id) => document.getElementById(id);
const LOCAL = "http://localhost:8790"; // the worker on your PC: groups, archive and the AI jobs go through it
const state = { rows: [], inbox: [], worker: {}, filter: "all", cache: {}, lib: { groups: [], archived: [] }, archived: new Set(), jobs: {}, editable: false, digests: {}, selecting: false, picked: new Set(), redo: new Map() };

// Owner mode: open the page once with ?owner on each of your devices.
const params = new URLSearchParams(location.search);
if (location.origin === LOCAL) localStorage.setItem("digestOwner", "1"); // served by the worker on your PC
if (params.has("owner")) {
  localStorage.setItem("digestOwner", params.get("owner") === "0" ? "" : "1");
  params.delete("owner");
  history.replaceState(null, "", location.pathname + (params.size ? `?${params}` : "") + location.hash); // remembered: keep the address clean
}
const shared = params.get("url") || findUrl(params.get("text")) || findUrl(params.get("title"));
if (shared) localStorage.setItem("digestOwner", "1"); // only you share into it
document.body.classList.toggle("is-owner", !!localStorage.getItem("digestOwner"));

async function load() {
  const [rows, issues] = await Promise.all([
    loadLib(),
    fetch("data/index.json", { cache: "no-cache" }).then((r) => (r.ok ? r.json() : [])).catch(() => []),
    fetch(`https://api.github.com/repos/${REPO}/issues?state=open&creator=${OWNER}&per_page=100`)
      .then((r) => (r.ok ? r.json() : [])).catch(() => []),
  ]).then(([, ...rest]) => rest);
  for (const r of rows) if (state.cache[r.n] && state.cache[r.n].processed !== r.processed) delete state.cache[r.n]; // reprocessed
  state.rows = rows.map(named);
  state.inbox = [];
  state.redo = new Map(); // entries whose issue is open again: Reprocess
  for (const i of issues) {
    const names = i.labels.map((l) => l.name);
    if (i.pull_request) continue;
    if (names.includes("status")) { // {"at", "state", "n", "step", "since"}; older workers wrote only the time
      let beat;
      try { beat = JSON.parse(i.body); } catch { beat = { at: i.body }; }
      if (!state.worker.at || beat.at > state.worker.at) state.worker = beat; // live status from this PC may be newer
      continue;
    }
    const url = findUrl(i.title) || findUrl(i.body);
    if (rows.some((r) => r.n === i.number)) { state.redo.set(i.number, names.includes("failed") ? "failed" : "pending"); continue; }
    state.inbox.push({
      n: i.number, url, title: findUrl(i.title) ? "" : i.title, added: i.created_at, issue: i.html_url, source: url ? detect(url) : "WEB",
      status: names.includes("failed") ? "failed" : names.includes("processing") ? "processing" : "pending",
    });
  }
  if (!online()) for (const i of state.inbox) if (i.status === "processing") i.status = "pending"; // PC went off mid-link
  render();
}

// Groups and archive: editable through the worker when this is your PC, read from the site otherwise.
async function loadLib() {
  if (document.body.classList.contains("is-owner") && matchMedia("(pointer: fine)").matches) {
    try {
      const r = await fetch(`${LOCAL}/api/lib`, { signal: AbortSignal.timeout(2000) });
      if (r.ok) return setLib(await r.json(), true);
    } catch {}
  }
  const lib = await fetch("data/library.json", { cache: "no-cache" }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  setLib(lib || {}, false);
}

function setLib(lib, editable) {
  state.lib = { groups: lib.groups || [], archived: lib.archived || [] };
  state.archived = new Set(state.lib.archived);
  state.jobs = lib.jobs || {};
  state.editable = editable;
}

async function libPost(action, body) {
  try {
    const r = await fetch(`${LOCAL}/api/lib/${action}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const data = await r.json().catch(() => ({ error: `HTTP ${r.status}` }));
    if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
    setLib(data, true);
    onJobs();
    render();
    pollJobs();
    return data;
  } catch (e) {
    toast(e instanceof TypeError ? "Can't reach the worker on your PC." : e.message);
    return null;
  }
}

let polling = null;
function pollJobs() { // AI jobs take a minute or two
  if (polling || !Object.values(state.jobs).some((j) => j.state === "running")) return;
  polling = setTimeout(async () => {
    polling = null;
    try { setLib(await (await fetch(`${LOCAL}/api/lib`)).json(), true); } catch { return; }
    onJobs();
    render();
    pollJobs();
  }, 3000);
}

function onJobs() {
  const j = state.jobs.suggest;
  if (state.wantSuggest && j && j.state !== "running" && j.at !== state.seenSuggest) {
    state.seenSuggest = j.at;
    state.wantSuggest = false;
    if (j.state === "error") toast(j.message);
    else openSuggest(j.result);
  }
}

const group = (id) => state.lib.groups.find((g) => String(g.id) === String(id));
const isArchived = (it) => !it.status && state.archived.has(it.n);
const rowOf = (n) => state.rows.find((r) => r.n === n);
const itemOf = (n) => rowOf(n) || state.inbox.find((i) => i.n === n); // groups can hold links still in the queue

let toastTimer;
function toast(msg, undo) {
  const el = $("toast");
  el.innerHTML = `<span>${esc(msg)}</span>${undo ? `<button type="button" class="link-btn">Undo</button>` : ""}`;
  el.hidden = false;
  if (undo) el.querySelector("button").onclick = () => { el.hidden = true; undo(); };
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), 6000);
}

function newGroup(entries = []) {
  const name = prompt("Group name");
  if (name && name.trim()) {
    libPost("create", { name, entries }).then((d) => {
      if (d) location.hash = `#/g/${Math.max(...d.groups.map((g) => g.id))}`;
    });
  }
}

function suggestGroup(skip = []) {
  state.suggestSkip = skip;
  state.wantSuggest = true;
  libPost("suggest", { skip });
}

function openSuggest(res) {
  $("suggest-name").value = res.name;
  $("suggest-why").textContent = res.why;
  $("suggest-entries").innerHTML = res.entries.map((n) => (rowOf(n)
    ? `<li><label><input type="checkbox" value="${n}" checked> <span>${esc(rowOf(n).title)}</span></label></li>` : "")).join("");
  $("suggest").showModal();
}

// What the worker is doing: its heartbeat issue (every minute and at each step), or live from the worker on this PC.
const online = () => !!state.worker.at && (Date.now() - new Date(state.worker.at)) / 6e4 < 5;
const ago = (iso) => {
  const m = Math.floor((Date.now() - new Date(iso)) / 6e4);
  return m < 1 ? "under a minute" : m < 60 ? `${m} min` : m < 2880 ? `${Math.round(m / 60)} h` : `${Math.round(m / 1440)} days`;
};

function workerStatus() {
  const el = $("worker"), w = state.worker;
  const waiting = state.inbox.filter((i) => i.status === "pending").length;
  const on = online();
  const job = Object.entries(state.jobs).find(([, j]) => j.state === "running")?.[0];
  let text;
  if (on && w.state === "processing") text = `#${w.n}: ${w.step || "Processing"} · ${ago(w.since)}`;
  else if (on && state.inbox.some((i) => i.status === "processing")) text = "Processing…"; // a worker from before status reports
  else if (on && job) text = job === "suggest" ? "Suggesting a group…" : "Writing a group digest…";
  else if (on) text = "PC online · idle";
  else text = w.at ? `PC offline · seen ${ago(w.at)} ago` : "PC not set up yet";
  el.className = "worker " + (on ? "on" : "off");
  el.textContent = text + (waiting ? ` · ${waiting} waiting` : "");
  el.title = on && w.state === "processing" ? `Processing issue #${w.n} since ${hhmm(w.since)}` : "";
}

// Live status on this PC: changes show within seconds, and a finished entry appears without a reload.
setInterval(async () => {
  if (!state.editable || document.hidden) return;
  try {
    const w = await (await fetch(`${LOCAL}/api/lib/status`)).json();
    const changed = [w.state, w.n, w.step].join() !== [state.worker.state, state.worker.n, state.worker.step].join();
    state.worker = w;
    if (!changed) workerStatus();
    else if (w.state === "idle") load();
    else render();
  } catch {}
}, 5000);

// Same rules as canonical() in worker/sources.py: one key per video or post, so a link added twice is caught.
// The worker decides (it also follows short links); this only warns early.
const WEB_TRACKING = /^(utm_\w+|fbclid|gclid|igshid|mc_cid|mc_eid|ref|ref_src|si)$/i;
function canonical(url) {
  let u;
  try { u = new URL(url.trim()); } catch { return url.trim(); }
  const host = u.hostname.replace(/^www\./, "").replace(/^m\./, ""), q = u.searchParams, path = u.pathname;
  if (host === "youtu.be" || host.endsWith("youtube.com")) {
    const m = path.match(/^\/(?:shorts|live|embed|v)\/([\w-]{11})/);
    const vid = host === "youtu.be" ? path.replace(/^\/+/, "").split("/")[0] : m ? m[1] : q.get("v") || "";
    if (/^[\w-]{11}$/.test(vid)) return `YT:${vid}`;
  }
  if (host.endsWith("bilibili.com")) {
    const m = path.match(/\/video\/(BV\w{10}|av\d+)/i);
    if (m) { const p = q.get("p") || "1"; return `BILI:${m[1]}` + (p !== "1" ? `:p${p}` : ""); }
  }
  if (["x.com", "twitter.com", "mobile.twitter.com", "fxtwitter.com", "vxtwitter.com", "fixupx.com"].includes(host)) {
    const m = path.match(/\/status(?:es)?\/(\d+)/);
    if (m) return `X:${m[1]}`;
  }
  if (host.endsWith("xiaohongshu.com")) {
    const m = path.match(/\/(?:explore|discovery\/item|item)\/([0-9a-f]{24})/);
    if (m) return `XHS:${m[1]}`;
  }
  const keep = [...new Set(q.keys())].sort().filter((k) => !WEB_TRACKING.test(k)).flatMap((k) => q.getAll(k).filter(Boolean).map((v) => [k, v]));
  return `WEB:${host}${path.replace(/\/+$/, "") || "/"}` + (keep.length ? "?" + new URLSearchParams(keep) : "");
}

function renderFilters() {
  const every = [...state.inbox, ...state.rows];
  const all = every.filter((i) => !isArchived(i));
  const count = (f) => all.filter(f).length;
  // Empty filters are hidden, except the one in use, so it can be switched off.
  const btn = (key, text, n) => (n || key === "all" || state.filter === key
    ? `<button type="button" class="filter" data-filter="${key}" aria-pressed="${state.filter === key}">${text} <span>${n}</span></button>` : "");
  const route = location.hash;
  const inGroups = route === "#/groups" || route.startsWith("#/g/");
  let html = `<button type="button" class="sec-tab" data-tab="entries" aria-current="${!inGroups && state.filter === "all" ? "page" : "false"}">Entries <span>${all.length}</span></button>`;
  const statuses = btn("pending", "Pending", count((i) => i.status === "pending" || i.status === "processing")) +
    btn("failed", "Failed", count((i) => i.status === "failed")) +
    btn("archived", "Archived", state.archived.size);
  if (statuses) html += `<p class="eyebrow">Status</p>` + statuses;
  const kinds = Object.keys(KIND).map((k) => btn(k, KIND[k], count((i) => i.kind === k))).join("");
  if (kinds) html += `<p class="eyebrow">Verdict</p>` + kinds;
  const used = SOURCES.filter(([code]) => all.some((i) => i.source === code));
  if (used.length) html += `<p class="eyebrow">Source</p>` + used.map(([code, name]) => btn(code, name, count((i) => i.source === code))).join("");
  // a browser that won't let a public page reach localhost: the worker serves this page itself too
  const elsewhere = !state.editable && document.body.classList.contains("is-owner") && matchMedia("(pointer: fine)").matches && online();
  if (state.lib.groups.length || state.editable || elsewhere) {
    const busy = state.jobs.suggest?.state === "running";
    const tools = state.editable ? `<span class="sec-tools"><button type="button" class="icon-btn" data-new-group aria-label="New group" title="New group (or drop an entry here)">${ICON.plus}</button>` +
      `<button type="button" class="icon-btn" data-suggest aria-label="${busy ? "Suggesting a group" : "Suggest a group"}" title="${busy ? "Suggesting…" : "Suggest a group"}" ${busy ? "disabled" : ""}>${ICON.spark}</button></span>` : "";
    html += `<div class="sec-split"></div><div class="sec-head tab-head"><button type="button" class="sec-tab" data-tab="groups" aria-current="${route === "#/groups" ? "page" : "false"}" title="All groups as a board">Groups <span>${state.lib.groups.length}</span></button>${tools}</div>` +
      state.lib.groups.map((g) => `<button type="button" class="filter" data-filter="g:${g.id}" data-group="${g.id}" aria-pressed="${state.filter === `g:${g.id}`}">${esc(g.name)} <span>${g.entries.filter(itemOf).length}</span></button>`).join("");
    if (elsewhere) {
      html += `<div class="group-actions"><a class="link-btn" href="${LOCAL}/digest/${esc(location.hash)}">Edit on this PC</a></div>`;
    }
  }
  $("filters").innerHTML = html;
}

function passes(item) {
  const f = state.filter;
  if (f.startsWith("g:")) return (group(f.slice(2))?.entries || []).includes(item.n);
  if (f === "archived") return isArchived(item);
  if (isArchived(item)) return false;
  if (f === "all") return true;
  if (f === "pending") return item.status === "pending" || item.status === "processing";
  if (f === "failed") return item.status === "failed";
  if (f in KIND) return item.kind === f;
  return item.source === f;
}

function renderLog(current) {
  const items = [...state.inbox, ...state.rows].filter(passes).sort((a, b) => b.added.localeCompare(a.added));
  if (!items.length) {
    const owner = document.body.classList.contains("is-owner");
    $("log").innerHTML = `<p class="empty">${state.filter === "all" ? (owner ? "Nothing yet. Add a link to start." : "Nothing here yet.") : "Nothing matches."}</p>`;
    return;
  }
  // Select sits on the first day's header line, so it costs no row of its own.
  const tools = state.editable ? `<span class="sec-tools">${state.selecting
    ? `<button type="button" class="link-btn" data-pick-all>All</button><button type="button" class="link-btn" data-select>Done</button>`
    : `<button type="button" class="icon-btn" data-select aria-label="Select entries" title="Pick entries to move, archive or reprocess">${ICON.check}</button>`}</span>` : "";
  let html = "", day = "";
  for (const it of items) {
    const d = dayLabel(it.added);
    if (d !== day) {
      const label = `<p class="eyebrow">${esc((day = d))}</p>`;
      html += html || !tools ? label : `<div class="sec-head">${label}${tools}</div>`;
    }
    if (it.status) {
      const step = state.worker.state === "processing" && state.worker.n === it.n && state.worker.step;
      const word = { pending: "Pending", processing: step ? `${step}…` : "Processing…", failed: "Failed" }[it.status];
      const shown = it.title || (it.url ? it.url.replace(/^https?:\/\/(www\.)?/, "") : `Issue #${it.n}`);
      html += `<a class="row" href="#/q/${it.n}"${it.n === current ? ' aria-current="true"' : ""} draggable="${state.editable}"><span class="row-title${it.title ? "" : " raw"}">${esc(shown)}</span><time>${hhmm(it.added)}</time><span class="row-meta"><span class="src">${esc(it.source)}</span><span class="${it.status}">${word}</span></span></a>`;
    } else {
      const kind = KIND[it.kind] ? `<b class="kind-${it.kind}">${KIND[it.kind]}</b> ` : "";
      const pick = state.selecting ? ` role="checkbox" aria-checked="${state.picked.has(it.n)}"` : it.n === current ? ' aria-current="true"' : "";
      const redo = state.redo.get(it.n);
      const live = state.worker.state === "processing" && state.worker.n === it.n && state.worker.step;
      const note = redo === "failed" ? `<b class="failed">Reprocess failed</b>` : redo ? `<b class="processing">${esc(live ? `${live}…` : "Reprocessing…")}</b>` : kind + esc(it.verdict);
      html += `<a class="row${isArchived(it) ? " archived" : ""}${state.selecting ? " picking" : ""}" href="#/e/${it.n}" data-n="${it.n}"${pick} draggable="${state.editable}">${state.selecting ? '<span class="pick" aria-hidden="true"></span>' : ""}<span class="row-title">${esc(it.title)}</span><time>${hhmm(it.added)}</time><span class="row-meta"><span class="src">${esc(it.source)}</span><span>${note}</span></span></a>`;
    }
  }
  $("log").innerHTML = html;
  $("log").querySelector("[aria-current]")?.scrollIntoView({ block: "nearest" });
}

async function renderEntry(n) {
  const box = $("entry");
  if (n == null) { box.innerHTML = `<p class="empty">${state.rows.length ? "Pick an entry." : "Entries show up here once your PC processes a link."}</p>`; return; }
  // no-cache: a reprocessed entry shows at once instead of after the 10-minute Pages cache
  const e = state.cache[n] || (state.cache[n] = await fetch(`entries/${n}.json`, { cache: "no-cache" }).then((r) => (r.ok ? r.json() : null)).then(named).catch(() => null));
  if (!e) { box.innerHTML = `<p class="empty">Couldn't load this entry.</p>`; return; }
  const ts = (t) => (t == null ? "" : `<a class="ts" href="${esc(safeUrl(atTime(e.url, e.source, t)))}" target="_blank" rel="noopener">${mmss(t)}</a>`);
  const v = e.verdict;
  const writer = e.ai ? `${e.ai === "claude" ? "Claude" : "Codex"}${e.model ? ` (${e.model})` : ""}` : "";
  const watcher = e.watched?.startsWith("whisper") ? "Whisper" : e.watched || ""; // what heard/watched the video
  const by = watcher || writer ? `by ${[watcher, writer].filter(Boolean).join(" + ")}` : "";
  const meta = [label(e.source), e.duration ? mmss(e.duration) : "", e.author, e.posted ? `Posted ${shortDate(e.posted)}` : "", `Added ${dayLabel(e.added)} ${hhmm(e.added)}`, by].filter(Boolean);
  const avatar = e.avatar ? `<img class="avatar" src="${esc(safeUrl(e.avatar))}" alt="" referrerpolicy="no-referrer" onerror="this.remove()">` : "";
  let html = `<div class="entry-head">
    <h1>${esc(e.title)}</h1>
    <div class="entry-meta"><span class="byline">${avatar}<span>${meta.map(esc).join(" · ")}</span></span>
      <a class="btn-ghost" href="${esc(safeUrl(e.url))}" target="_blank" rel="noopener">Open original ${ICON.out}</a></div>
  </div>
  ${entryTools(e.n)}
  <div class="verdict kind-${esc(v.kind)}"><span class="kind-label">${KIND[v.kind] || ""}</span><strong>${esc(v.text)}</strong>${v.watch_from != null ? `<a class="btn" href="${esc(safeUrl(atTime(e.url, e.source, v.watch_from)))}" target="_blank" rel="noopener">${ICON.play} Play from ${mmss(v.watch_from)}</a>` : ""}</div>
  <p class="tldr">${esc(e.tldr)}</p>`;
  if (e.diagram && e.diagram.steps.length) {
    html += `<div class="section"><p class="eyebrow">${esc(e.diagram.title)}</p><div class="flow">${e.diagram.steps
      .map((s) => `<div>${esc(s)}</div>`).join(`<span class="arrow" aria-hidden="true">${ICON.arrow}</span>`)}</div></div>`;
  }
  if (e.takeaways.length) {
    html += `<div class="section"><p class="eyebrow">Takeaways</p><ul class="takeaways">${e.takeaways
      .map((t) => `<li><span class="tk-type">${esc(t.type)}</span><span>${esc(t.text)}</span>${ts(t.t)}</li>`).join("")}</ul></div>`;
  }
  if (e.moments.length) {
    html += `<div class="moments">${e.moments.map((m) => `<a href="${esc(safeUrl(atTime(e.url, e.source, m.t)))}" target="_blank" rel="noopener">
      <img src="entries/${e.n}/${m.t}.jpg" alt="${esc(m.caption || "Frame at " + mmss(m.t))}" loading="lazy"><span><span class="ts">${mmss(m.t)}</span> ${esc(m.caption)}</span></a>`).join("")}</div>`;
  }
  for (const q of e.quotes) html += `<blockquote>“${esc(q.text)}” ${ts(q.t)}</blockquote>`;
  const mentioned = e.mentions || e.tools || []; // tools: entries written before mentions
  if (mentioned.length) {
    html += `<div class="section"><p class="eyebrow">Mentioned</p><ul class="tool-list">${mentioned
      .map((t) => `<li>${t.url ? `<a class="tool-name" href="${esc(safeUrl(t.url))}" target="_blank" rel="noopener">${esc(t.name)}</a>` : `<span class="tool-name">${esc(t.name)}</span>`}${t.kind ? `<span class="src">${esc(t.kind)}</span>` : ""}<span>${esc(t.what)}</span>${ts(t.t)}</li>`).join("")}</ul></div>`;
  }
  if (e.note) html += `<p class="note">Your note: ${esc(e.note)}</p>`;
  box.innerHTML = html;
}

const REDO = `<option value="">Reprocess…</option><option value="default">With the default AI</option><option value="codex">With Codex</option><option value="claude">With Claude</option>`;

function entryTools(n, waiting = false) {
  const mine = state.lib.groups.filter((g) => g.entries.includes(n));
  const chips = mine.map((g) => `<span class="chip"><a href="#/g/${g.id}">${esc(g.name)}</a>${state.editable
    ? `<button type="button" data-ungroup="${g.id}" aria-label="Remove from ${esc(g.name)}">×</button>` : ""}</span>`).join("");
  if (!state.editable) return chips ? `<div class="entry-tools">${chips}</div>` : "";
  const others = state.lib.groups.filter((g) => !g.entries.includes(n));
  return `<div class="entry-tools" data-n="${n}">${chips}
    <select class="add-group" aria-label="Add to group"><option value="">Add to group…</option>${others.map((g) => `<option value="${g.id}">${esc(g.name)}</option>`).join("")}<option value="new">New group…</option></select>
    ${waiting ? "" : `<select class="add-group redo" aria-label="Reprocess">${REDO}</select>
    <button type="button" class="btn-ghost" data-archive title="Shortcut: E">${state.archived.has(n) ? "Unarchive" : "Archive"}</button>`}</div>`;
}

// A link still in the queue: what is known so far, in the same place as an entry.
function renderPending(n) {
  const box = $("entry"), it = state.inbox.find((i) => i.n === n);
  if (!it) {
    if (rowOf(n)) location.replace(`#/e/${n}`); // processed while open
    else box.innerHTML = `<p class="empty">This link isn't in the queue any more.</p>`;
    return;
  }
  const live = state.worker.state === "processing" && state.worker.n === n && state.worker.step;
  const failed = it.status === "failed";
  const status = failed ? "Failed" : live ? `${live}…` : it.status === "processing" ? "Processing…" : online() ? "Waiting" : "Waiting for your PC";
  const meta = [label(it.source), `${dayLabel(it.added)} ${hhmm(it.added)}`, `issue #${n}`];
  box.innerHTML = `<div class="entry-head">
    <h1${it.title ? "" : ' class="raw-title"'}>${esc(it.title || it.url || `Issue #${n}`)}</h1>
    <div class="entry-meta"><span>${meta.map(esc).join(" · ")}</span>
      ${it.url ? `<a class="btn-ghost" href="${esc(safeUrl(it.url))}" target="_blank" rel="noopener">Open original ${ICON.out}</a>` : ""}</div>
  </div>
  ${entryTools(n, true)}
  <div class="verdict waiting${failed ? " failed-box" : ""}"><span class="kind-label">${esc(status)}</span>
    <strong id="why">${failed ? "The worker couldn't build this entry." : "The summary shows here once your PC processes it."}</strong>
    ${failed && state.editable ? `<button type="button" class="btn" data-retry>Try again</button>` : ""}</div>
  <p class="muted"><a href="${esc(it.issue)}" target="_blank" rel="noopener">Issue on GitHub ${ICON.out}</a></p>`;
  if (failed) { // the worker's comment says why
    fetch(`https://api.github.com/repos/${REPO}/issues/${n}/comments?per_page=100`).then((r) => (r.ok ? r.json() : [])).then((cs) => {
      const why = cs.map((c) => c.body).reverse().find((b) => b.startsWith("Failed"));
      if (why && $("why") && location.hash === `#/q/${n}`) $("why").textContent = why.split("\n")[0];
    }).catch(() => {});
  }
}

async function groupDigest(g) {
  const key = `${g.id}@${g.digestedAt}`;
  if (!(key in state.digests)) {
    state.digests[key] = await fetch(state.editable ? `${LOCAL}/api/lib/group?id=${g.id}` : `data/groups/${g.id}.json`, { cache: "no-cache" })
      .then((r) => (r.ok ? r.json() : null)).catch(() => null);
  }
  return state.digests[key];
}

async function renderGroup(id) {
  const box = $("entry"), g = group(id);
  if (!g) { box.innerHTML = `<p class="empty">This group is gone.</p>`; return; }
  const rows = g.entries.map(rowOf).filter(Boolean);
  const job = state.jobs[`digest:${g.id}`] || {};
  const running = job.state === "running";
  const fresh = rows.filter((r) => !(g.digested || []).includes(r.n)).length;
  const d = g.digestedAt ? await groupDigest(g) : null;
  if (location.hash !== `#/g/${id}`) return; // moved on while it loaded
  const meta = [`${rows.length} ${rows.length === 1 ? "entry" : "entries"}`, d ? `digest of ${d.entries.length}, ${dayLabel(d.at)}` : ""].filter(Boolean).join(" · ");
  let html = `<div class="entry-head"><p class="eyebrow">Group</p><h1>${esc(g.name)}</h1><div class="entry-meta"><span>${esc(meta)}</span></div>`;
  if (state.editable) {
    const label = running ? "Writing digest…" : !d ? "Write digest" : fresh ? `Update digest · ${fresh} new` : "Rewrite digest";
    html += `<div class="group-tools"><button type="button" class="btn" data-digest ${running || !rows.length ? "disabled" : ""}>${label}</button>
      <button type="button" class="link-btn" data-rename>Rename</button><button type="button" class="link-btn danger" data-delete>Delete group</button></div>`;
  }
  html += `</div>`;
  if (job.state === "error") html += `<p class="error-line">The last digest failed: ${esc(job.message)}</p>`;
  if (running) html += `<p class="muted">Reading ${rows.length} ${rows.length === 1 ? "entry" : "entries"}. This takes a minute or two.</p>`;
  if (d) {
    const ref = (ns) => ns.map((n) => (d.entries.includes(n)
      ? `<a class="ref" href="#/e/${n}" title="${esc(rowOf(n)?.title || "#" + n)}">${d.entries.indexOf(n) + 1}</a>` : "")).join("");
    html += `<p class="tldr">${esc(d.overview)}</p>`;
    for (const s of d.sections) {
      html += `<div class="section"><p class="eyebrow">${esc(s.title)}</p><ul class="points">${s.points.map((p) => `<li>${esc(p.text)} ${ref(p.entries)}</li>`).join("")}</ul></div>`;
    }
    const mentioned = d.mentions || d.tools || [];
    if (mentioned.length) html += `<div class="section"><p class="eyebrow">Mentioned</p><ul class="tool-list">${mentioned.map((t) => `<li><span class="tool-name">${esc(t.name)}</span>${t.kind ? `<span class="src">${esc(t.kind)}</span>` : ""}<span>${esc(t.what)}</span>${ref(t.entries)}</li>`).join("")}</ul></div>`;
    html += `<div class="section"><p class="eyebrow">Sources</p><ol class="sources">${d.entries.map((n) => `<li><a href="#/e/${n}">${esc(rowOf(n)?.title || "#" + n)}</a></li>`).join("")}</ol></div>`;
  } else if (!running) {
    html += `<p class="empty">${rows.length ? "No digest yet." : state.editable ? "Empty. Drag entries from the list onto this group's name, or add them from an entry." : "Empty."}</p>`;
  }
  box.innerHTML = html;
}

// Groups as a board: a column per group, cards are entries; drag a card to move it between groups.
function boardCard(it, from) {
  const word = { pending: "Pending", processing: "Processing…", failed: "Failed" }[it.status];
  const meta = it.status ? `<span class="${it.status}">${word}</span>` : KIND[it.kind] ? `<b class="kind-${it.kind}">${KIND[it.kind]}</b>` : "";
  const title = it.title || (it.url ? it.url.replace(/^https?:\/\/(www\.)?/, "") : `Issue #${it.n}`);
  return `<a class="bcard" href="#/${it.status ? "q" : "e"}/${it.n}" data-n="${it.n}" data-from="${from}" draggable="${state.editable}">` +
    `<span class="bcard-title">${esc(title)}</span><span class="row-meta"><span class="src">${esc(it.source)}</span>${meta}</span></a>`;
}

function renderBoard() {
  const grouped = new Set(state.lib.groups.flatMap((g) => g.entries));
  const loose = state.rows.filter((r) => !grouped.has(r.n) && !isArchived(r)).sort((a, b) => b.added.localeCompare(a.added));
  const col = (key, name, items, empty) => `<section class="bcol" data-col="${key}"><div class="bcol-head">${name}<span>${items.length}</span></div>` +
    `<div class="bcol-cards">${items.map((it) => boardCard(it, key)).join("") || `<p class="bcol-empty">${empty}</p>`}</div></section>`;
  const busy = state.jobs.suggest?.state === "running";
  let html = `<div class="entry-head board-head"><h1>Groups</h1>${state.editable
    ? `<div class="group-tools"><button type="button" class="btn" data-new-group>New group</button><button type="button" class="link-btn" data-suggest ${busy ? "disabled" : ""}>${busy ? "Suggesting…" : "Suggest a group"}</button></div>` : ""}</div>`;
  html += `<div class="board">` + col("none", `<span class="bcol-name">Not in a group</span>`, loose, "Everything is in a group.") +
    state.lib.groups.map((g) => col(g.id, `<a class="bcol-name" href="#/g/${g.id}" title="Open the digest">${esc(g.name)}</a>`,
      g.entries.map(itemOf).filter(Boolean), state.editable ? "Drop entries here." : "Empty.")).join("") +
    (state.editable ? `<button type="button" class="bcol bcol-new" data-new-group>${ICON.plus} New group</button>` : "") + `</div>`;
  if (state.editable) html += `<p class="hint">Drag a card to another group to move it, or onto Not in a group to take it out.</p>`;
  $("entry").innerHTML = html;
}

// Drop a card on a column: move it there (out of the group it came from).
async function moveCard(n, from, to) {
  if (to === from) return;
  const src = from === "none" ? null : group(from), dst = to === "none" ? null : group(to);
  if (dst?.entries.includes(n)) {
    if (src) await libPost("remove", { id: src.id, n });
    return toast(`Already in ${dst.name}`);
  }
  if (dst && !(await libPost("add", { id: dst.id, entries: [n] }))) return;
  if (src) await libPost("remove", { id: src.id, n });
  const undo = () => (dst ? libPost("remove", { id: dst.id, n }) : Promise.resolve()).then(() => src && libPost("add", { id: src.id, entries: [n] }));
  toast(dst ? `Moved to ${dst.name}` : `Taken out of ${src.name}`, undo);
}

function render() {
  const m = location.hash.match(/^#\/[eq]\/(\d+)/); // e: entry, q: link still waiting in the queue
  const g = location.hash.match(/^#\/g\/(\d+)/);
  const board = location.hash === "#/groups";
  if (g) state.filter = `g:${g[1]}`;
  else if (board && state.filter.startsWith("g:")) state.filter = "all";
  if (state.filter.startsWith("g:") && !group(state.filter.slice(2))) state.filter = "all"; // deleted
  const wide = matchMedia("(min-width: 1000px)").matches;
  const first = state.rows.find(passes);
  const n = m ? +m[1] : !g && wide && first ? first.n : null;
  document.body.classList.toggle("view-entry", !!(m || g || board));
  document.body.classList.toggle("view-board", board);
  workerStatus();
  renderFilters();
  renderLog(n);
  renderBulk();
  if (board) renderBoard();
  else if (g) renderGroup(+g[1]);
  else if (location.hash.startsWith("#/q/")) renderPending(n);
  else renderEntry(n);
  if (m && !wide) scrollTo(0, 0);
}

// Adding a link = opening a filled-in GitHub issue; the PC worker picks it up from there.
function addLink(url, note) {
  url = findUrl(url) || url.trim();
  if (!/^https?:\/\//i.test(url)) return false;
  const key = canonical(url);
  const done = state.rows.find((r) => r.key === key);
  if (done) { toast(`Already in the digest: ${done.title}`); location.hash = `#/e/${done.n}`; return true; }
  const queued = state.inbox.find((i) => i.url && canonical(i.url) === key);
  if (queued) { toast(`Already waiting as issue #${queued.n}`); return true; }
  if (token()) { addWithToken(url, note); return true; }
  if (state.editable) { addOnPC(url, note); return true; }
  const body = note ? `${url}\n\n${note}` : url;
  window.open(`https://github.com/${REPO}/issues/new?title=${encodeURIComponent(url)}&body=${encodeURIComponent(body)}`, "_blank", "noopener");
  return true;
}

function added(n, url, title = "") {
  toast(`Added as #${n}`);
  state.inbox.unshift({ n, url, title, added: new Date().toISOString(), issue: `https://github.com/${REPO}/issues/${n}`, source: detect(url), status: "pending" });
  render();
  setTimeout(load, 8000); // GitHub's issue list lags a few seconds
}
function notAdded(url, why) {
  toast(`Not added: ${why}`);
  $("add-url").value ||= url;
}

async function addOnPC(url, note) { // the worker opens the issue with its own GitHub login
  try {
    const r = await fetch(`${LOCAL}/api/lib/link`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ url, note }) });
    const data = await r.json().catch(() => ({ error: `HTTP ${r.status}` }));
    if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
    if (data.dup) { toast("Already in the digest"); location.hash = `#/e/${data.dup}`; return; }
    added(data.n, url);
  } catch (e) {
    notAdded(url, e instanceof TypeError ? "can't reach the worker on your PC" : e.message);
  }
}

// A GitHub token saved on this device lets Add open the issue itself, PC on or off.
const token = () => localStorage.getItem("digestToken") || "";
document.body.classList.toggle("has-token", !!token());

async function quickTitle(url) { // the sites that let a page read them; the worker names the rest
  const opt = { signal: AbortSignal.timeout(4000) };
  try {
    const src = detect(url);
    if (src === "YT" || src === "SHORTS") return (await (await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(url)}`, opt)).json()).title || "";
    const id = src === "X" && url.match(/\/status\/(\d+)/)?.[1];
    if (id) return ((await (await fetch(`https://api.fxtwitter.com/status/${id}`, opt)).json()).tweet?.text || "").split("\n")[0].slice(0, 120);
  } catch {}
  return "";
}

async function addWithToken(url, note) {
  try {
    const title = (await quickTitle(url)).replace(/\s+/g, " ").trim().slice(0, 200);
    const r = await fetch(`https://api.github.com/repos/${REPO}/issues`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token()}`, Accept: "application/vnd.github+json" },
      body: JSON.stringify({ title: title || url, body: note ? `${url}\n\n${note}` : url }),
    });
    const data = await r.json().catch(() => ({}));
    if ([401, 403, 404].includes(r.status)) throw new Error("GitHub refused the token. Set it up again.");
    if (!r.ok) throw new Error(data.message || `HTTP ${r.status}`);
    added(data.number, url, title);
  } catch (e) {
    notAdded(url, e instanceof TypeError ? "can't reach GitHub" : e.message);
  }
}

function openToken() {
  const q = new URLSearchParams({ name: "Digest Add", description: "Lets the Digest page open issues from this device.", target_name: OWNER, expires_in: "366", issues: "write" });
  $("token-new").href = `https://github.com/settings/personal-access-tokens/new?${q}`;
  $("token-value").value = "";
  $("token-msg").textContent = token() ? "A token is saved on this device." : "";
  $("token-forget").hidden = !token();
  $("token").showModal();
}
document.addEventListener("click", (ev) => { if (ev.target.closest("[data-token]")) openToken(); });
$("token-cancel").addEventListener("click", () => $("token").close());
$("token-forget").addEventListener("click", () => {
  localStorage.removeItem("digestToken");
  document.body.classList.remove("has-token");
  $("token").close();
  toast("Token removed from this device");
});
$("token-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const t = $("token-value").value.trim();
  if (!t) return $("token-value").focus();
  $("token-msg").textContent = "Checking…";
  try { // must be the owner's: the worker only takes issues the owner opened
    const r = await fetch("https://api.github.com/user", { headers: { Authorization: `Bearer ${t}` } });
    const me = await r.json();
    if (!r.ok) throw new Error("GitHub refused this token.");
    if (me.login.toLowerCase() !== OWNER.toLowerCase()) throw new Error(`This token belongs to ${me.login}, not ${OWNER}.`);
  } catch (e) {
    $("token-msg").textContent = e instanceof TypeError ? "Can't reach GitHub." : e.message;
    return;
  }
  localStorage.setItem("digestToken", t);
  document.body.classList.add("has-token");
  $("token").close();
  toast("Token saved. Add now opens issues directly.");
});

function openSheet(url = "") {
  $("sheet-url").value = url;
  $("sheet-note").value = "";
  $("sheet-how").textContent = token() || state.editable ? "Adds it now." : "Confirm on GitHub.";
  showDetected();
  $("sheet").showModal();
}
function showDetected() {
  const url = findUrl($("sheet-url").value);
  $("sheet-detected").innerHTML = url ? `<span class="src">${esc(detect(url))}</span>${esc(label(detect(url)))}` : "";
}

$("filters").addEventListener("click", (ev) => {
  if (ev.target.closest("[data-new-group]")) return newGroup();
  if (ev.target.closest("[data-suggest]")) return suggestGroup();
  const tab = ev.target.closest("[data-tab]");
  if (tab) {
    if (tab.dataset.tab === "groups") { location.hash = "#/groups"; return; }
    state.filter = "all";
    if (location.hash === "#/" || location.hash === "") render(); else location.hash = "#/";
    return;
  }
  const b = ev.target.closest("[data-filter]");
  if (!b) return;
  if (b.dataset.group) { location.hash = `#/g/${b.dataset.group}`; return; }
  state.filter = b.dataset.filter;
  if (location.hash.startsWith("#/g/") || location.hash === "#/groups") location.hash = "#/";
  else render();
});

// Drag an entry from the list onto a group (or New group) in the sidebar.
const DRAG = "application/x-digest-entry";
$("log").addEventListener("dragstart", (ev) => {
  const a = ev.target.closest?.('a[href^="#/e/"], a[href^="#/q/"]');
  if (!a || !state.editable) return;
  ev.dataTransfer.setData(DRAG, a.getAttribute("href").slice(4));
  ev.dataTransfer.effectAllowed = "copy";
  document.body.classList.add("dragging");
});
addEventListener("dragend", () => document.body.classList.remove("dragging"));
const dropTarget = (ev) => (ev.dataTransfer.types.includes(DRAG) ? ev.target.closest?.("[data-group], [data-new-group]") : null);
$("filters").addEventListener("dragover", (ev) => {
  const t = dropTarget(ev);
  if (!t) return;
  ev.preventDefault();
  ev.dataTransfer.dropEffect = "copy";
  t.classList.add("drop");
});
$("filters").addEventListener("dragleave", (ev) => {
  const t = ev.target.closest?.(".drop");
  if (t && !t.contains(ev.relatedTarget)) t.classList.remove("drop");
});
$("filters").addEventListener("drop", (ev) => {
  const t = dropTarget(ev);
  if (!t) return;
  ev.preventDefault();
  t.classList.remove("drop");
  document.body.classList.remove("dragging");
  const n = +ev.dataTransfer.getData(DRAG);
  if (!t.dataset.group) return newGroup([n]);
  const g = group(t.dataset.group);
  if (g.entries.includes(n)) return toast(`Already in ${g.name}`);
  libPost("add", { id: g.id, entries: [n] }).then((d) => d && toast(`Added to ${g.name}`, () => libPost("remove", { id: g.id, n })));
});

// Board: drag cards between columns.
const FROM = "application/x-digest-from";
$("entry").addEventListener("click", (ev) => {
  if (!$("entry").querySelector(".board")) return;
  if (ev.target.closest("[data-new-group]")) return newGroup();
  if (ev.target.closest("[data-suggest]")) return suggestGroup();
});
$("entry").addEventListener("dragstart", (ev) => {
  const c = ev.target.closest?.(".bcard");
  if (!c || !state.editable) return;
  ev.dataTransfer.setData(DRAG, c.dataset.n);
  ev.dataTransfer.setData(FROM, c.dataset.from);
  ev.dataTransfer.effectAllowed = "move";
  document.body.classList.add("dragging");
});
const colTarget = (ev) => (ev.dataTransfer.types.includes(DRAG) ? ev.target.closest?.(".bcol") : null);
$("entry").addEventListener("dragover", (ev) => {
  const t = colTarget(ev);
  if (!t) return;
  ev.preventDefault();
  t.classList.add("drop");
});
$("entry").addEventListener("dragleave", (ev) => {
  const t = ev.target.closest?.(".drop");
  if (t && !t.contains(ev.relatedTarget)) t.classList.remove("drop");
});
$("entry").addEventListener("drop", (ev) => {
  const t = colTarget(ev);
  if (!t) return;
  ev.preventDefault();
  t.classList.remove("drop");
  document.body.classList.remove("dragging");
  const n = +ev.dataTransfer.getData(DRAG), from = ev.dataTransfer.getData(FROM) || "none";
  if (t.dataset.newGroup !== undefined) return newGroup([n]);
  moveCard(n, from, t.dataset.col);
});

// Select: pick entries in the list, then act on all of them from the bar at the bottom.
function stopSelecting() {
  state.selecting = false;
  state.picked.clear();
  render();
}
function renderBulk() {
  const el = $("bulk");
  el.hidden = !state.selecting;
  document.body.classList.toggle("selecting", state.selecting);
  if (!state.selecting) return;
  const ns = [...state.picked], off = ns.length ? "" : " disabled";
  const here = state.filter.startsWith("g:") ? group(state.filter.slice(2)) : null;
  const targets = state.lib.groups.filter((g) => g !== here);
  el.innerHTML = `<span class="bulk-count">${ns.length} selected</span>
    <select class="add-group" data-bulk="group" aria-label="${here ? "Move" : "Add"} to group"${off}><option value="">${here ? "Move" : "Add"} to group…</option>${targets.map((g) => `<option value="${g.id}">${esc(g.name)}</option>`).join("")}<option value="new">New group…</option></select>
    ${here ? `<button type="button" class="btn-ghost" data-bulk="ungroup"${off}>Remove from group</button>` : ""}
    <button type="button" class="btn-ghost" data-bulk="archive"${off}>${ns.length && ns.every((n) => state.archived.has(n)) ? "Unarchive" : "Archive"}</button>
    <select class="add-group" data-bulk="redo" aria-label="Reprocess"${off}>${REDO}</select>`;
}
const howMany = (ns) => (ns.length === 1 ? `#${ns[0]}` : `${ns.length} entries`);

async function bulk(action, value) {
  const ns = [...state.picked];
  const here = state.filter.startsWith("g:") ? group(state.filter.slice(2)) : null;
  if (action === "redo") return reprocess(ns, value);
  if (action === "archive") {
    const on = !ns.every((n) => state.archived.has(n));
    if (await libPost("archive", { ns, on })) toast(`${on ? "Archived" : "Unarchived"} ${howMany(ns)}`, () => libPost("archive", { ns, on: !on }));
  } else if (action === "ungroup") {
    if (await libPost("remove", { id: here.id, ns })) toast(`Removed ${howMany(ns)} from ${here.name}`, () => libPost("add", { id: here.id, entries: ns }));
  } else if (action === "group") {
    if (value === "new") newGroup(ns);
    else if (!(await libPost("add", { id: +value, entries: ns }))) return;
    if (here) await libPost("remove", { id: here.id, ns }); // moving out of the group on screen
    if (value !== "new") toast(`${here ? "Moved" : "Added"} ${howMany(ns)} to ${group(value).name}`);
  }
  stopSelecting();
}

async function reprocess(ns, ai) {
  const who = { default: "the default AI", codex: "Codex", claude: "Claude" }[ai];
  if (!confirm(`Reprocess ${ns.length === 1 ? "this entry" : `${ns.length} entries`} with ${who}? The new version replaces the old one.`)) return;
  try {
    const r = await fetch(`${LOCAL}/api/lib/reprocess`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ns, ai: ai === "default" ? "" : ai }) });
    const data = await r.json().catch(() => ({ error: `HTTP ${r.status}` }));
    if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
    for (const n of data.ns) state.redo.set(n, "pending");
    toast(`Reprocessing ${howMany(data.ns)}`);
    if (state.selecting) stopSelecting();
    else render();
  } catch (e) {
    toast(e instanceof TypeError ? "Can't reach the worker on your PC." : e.message);
  }
}

$("log").addEventListener("click", (ev) => {
  if (ev.target.closest("[data-select]")) {
    state.selecting = !state.selecting;
    state.picked.clear();
    return render();
  }
  if (ev.target.closest("[data-pick-all]")) {
    const shown = [...document.querySelectorAll("#log [data-n]")].map((a) => +a.dataset.n);
    const all = shown.every((n) => state.picked.has(n));
    for (const n of shown) all ? state.picked.delete(n) : state.picked.add(n);
  } else {
    const row = state.selecting && ev.target.closest("[data-n]");
    if (!row) return;
    ev.preventDefault();
    const n = +row.dataset.n;
    state.picked.has(n) ? state.picked.delete(n) : state.picked.add(n);
  }
  renderLog(null);
  renderBulk();
});
$("bulk").addEventListener("click", (ev) => {
  const b = ev.target.closest("button[data-bulk]");
  if (b) bulk(b.dataset.bulk);
});
$("bulk").addEventListener("change", (ev) => {
  const sel = ev.target.closest("select[data-bulk]");
  if (!sel || !sel.value) return;
  const v = sel.value;
  sel.value = "";
  bulk(sel.dataset.bulk, v);
});

function archive(n, on, next) {
  libPost("archive", { n, on }).then((d) => {
    if (!d) return;
    if (on && next && state.filter !== "archived") location.hash = next;
    toast(on ? "Archived" : "Back in the list", () => libPost("archive", { n, on: !on }));
  });
}
const nextEntry = () => {
  const links = [...document.querySelectorAll('#log a[href^="#/e/"], #log a[href^="#/q/"]')].map((a) => a.getAttribute("href"));
  const at = links.indexOf(document.querySelector("#log [aria-current]")?.getAttribute("href"));
  return at < 0 ? null : links[at + 1] || links[at - 1] || null;
};

$("entry").addEventListener("change", (ev) => {
  const sel = ev.target.closest(".add-group");
  if (!sel || !sel.value) return;
  const n = +sel.closest("[data-n]").dataset.n;
  if (sel.classList.contains("redo")) reprocess([n], sel.value);
  else if (sel.value === "new") newGroup([n]);
  else libPost("add", { id: +sel.value, entries: [n] });
  sel.value = "";
});
$("entry").addEventListener("click", (ev) => {
  if (ev.target.closest("[data-retry]")) {
    const n = +location.hash.slice(4);
    fetch(`${LOCAL}/api/lib/retry`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ n }) })
      .then((r) => r.json().then((d) => { if (!r.ok) throw new Error(d.error); toast("Trying again"); setTimeout(load, 3000); }))
      .catch((e) => toast(e instanceof TypeError ? "Can't reach the worker on your PC." : e.message));
    return;
  }
  const t = ev.target.closest("[data-ungroup], [data-archive], [data-digest], [data-rename], [data-delete]");
  if (!t) return;
  const n = +t.closest("[data-n]")?.dataset.n;
  const g = group(location.hash.match(/^#\/g\/(\d+)/)?.[1]);
  if (t.dataset.ungroup) libPost("remove", { id: +t.dataset.ungroup, n });
  else if (t.hasAttribute("data-archive")) archive(n, !state.archived.has(n), nextEntry());
  else if (t.hasAttribute("data-digest")) libPost("digest", { id: g.id });
  else if (t.hasAttribute("data-rename")) {
    const name = prompt("Rename group", g.name);
    if (name && name.trim()) libPost("rename", { id: g.id, name });
  } else if (t.hasAttribute("data-delete") && confirm(`Delete the group "${g.name}"? Its entries stay; only the group and its digest go.`)) {
    libPost("delete", { id: g.id }).then((d) => d && (location.hash = "#/"));
  }
});

$("suggest-form").addEventListener("submit", () => {
  const entries = [...$("suggest-entries").querySelectorAll("input:checked")].map((i) => +i.value);
  libPost("create", { name: $("suggest-name").value, entries }).then((d) => {
    if (d) location.hash = `#/g/${Math.max(...d.groups.map((g) => g.id))}`;
  });
});
$("suggest-cancel").addEventListener("click", () => $("suggest").close());
$("suggest-again").addEventListener("click", () => {
  $("suggest").close();
  suggestGroup([...(state.suggestSkip || []), $("suggest-name").value]);
});
$("add-form").addEventListener("submit", (ev) => {
  ev.preventDefault();
  if (addLink($("add-url").value)) $("add-url").value = "";
});
$("fab").addEventListener("click", () => openSheet());
$("sheet-cancel").addEventListener("click", () => $("sheet").close());
$("sheet-url").addEventListener("input", showDetected);
$("sheet-paste").addEventListener("click", async () => {
  try { $("sheet-url").value = await navigator.clipboard.readText(); showDetected(); } catch { $("sheet-url").focus(); }
});
$("sheet-form").addEventListener("submit", (ev) => {
  if (!addLink($("sheet-url").value, $("sheet-note").value.trim())) { ev.preventDefault(); $("sheet-url").focus(); }
});
addEventListener("hashchange", render);
addEventListener("keydown", (ev) => { // j / k: next / previous entry in the list as filtered; e: archive it
  if (ev.key === "Escape" && state.selecting && !ev.target.closest?.("dialog")) return stopSelecting();
  if (ev.ctrlKey || ev.metaKey || ev.altKey || ev.target.closest?.("input, textarea, select, dialog")) return;
  if (ev.key === "e" && state.editable) {
    const n = +(location.hash.match(/^#\/e\/(\d+)/)?.[1] || document.querySelector("#log [aria-current]")?.getAttribute("href").slice(4) || 0);
    if (n) archive(n, !state.archived.has(n), nextEntry());
    return;
  }
  if (ev.key !== "j" && ev.key !== "k") return;
  const links = [...document.querySelectorAll('#log a[href^="#/e/"], #log a[href^="#/q/"]')].map((a) => a.getAttribute("href"));
  const at = links.indexOf(document.querySelector("#log [aria-current]")?.getAttribute("href"));
  const next = links[at + (ev.key === "j" ? 1 : -1)] || links[at < 0 ? 0 : at];
  if (next) location.hash = next;
});
matchMedia("(min-width: 1000px)").addEventListener("change", render);
addEventListener("focus", load); // coming back from GitHub shows the new link

load();
if (shared) openSheet(shared);
