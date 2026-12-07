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
};
const $ = (id) => document.getElementById(id);
const state = { rows: [], inbox: [], beat: null, filter: "all", cache: {} };

// Owner mode: open the page once with ?owner on each of your devices.
const params = new URLSearchParams(location.search);
if (params.has("owner")) localStorage.setItem("digestOwner", params.get("owner") === "0" ? "" : "1");
const shared = params.get("url") || findUrl(params.get("text")) || findUrl(params.get("title"));
if (shared) localStorage.setItem("digestOwner", "1"); // only you share into it
document.body.classList.toggle("is-owner", !!localStorage.getItem("digestOwner"));

async function load() {
  const [rows, issues] = await Promise.all([
    fetch("data/index.json", { cache: "no-cache" }).then((r) => (r.ok ? r.json() : [])).catch(() => []),
    fetch(`https://api.github.com/repos/${REPO}/issues?state=open&creator=${OWNER}&per_page=100`)
      .then((r) => (r.ok ? r.json() : [])).catch(() => []),
  ]);
  state.rows = rows;
  state.inbox = [];
  for (const i of issues) {
    const names = i.labels.map((l) => l.name);
    if (i.pull_request) continue;
    if (names.includes("status")) { state.beat = i.body; continue; }
    const url = findUrl(i.title) || findUrl(i.body);
    if (rows.some((r) => r.n === i.number)) continue; // processed but not closed yet
    state.inbox.push({
      n: i.number, url, added: i.created_at, issue: i.html_url, source: url ? detect(url) : "WEB",
      status: names.includes("failed") ? "failed" : names.includes("processing") ? "processing" : "pending",
    });
  }
  if (!online()) for (const i of state.inbox) if (i.status === "processing") i.status = "pending"; // PC went off mid-link
  render();
}

const online = () => !!state.beat && (Date.now() - new Date(state.beat)) / 6e4 < 5; // the worker beats every minute

function workerStatus() {
  const el = $("worker");
  const waiting = state.inbox.filter((i) => i.status === "pending").length;
  const busy = state.inbox.some((i) => i.status === "processing");
  const on = online();
  el.className = "worker " + (on ? "on" : "off");
  const wait = waiting ? ` · ${waiting} waiting` : "";
  el.textContent = busy ? `Processing…${wait}` : on ? `PC online${wait}` : state.beat ? `PC offline${wait}` : "PC not set up yet";
}

function renderFilters() {
  const all = [...state.inbox, ...state.rows];
  const count = (f) => all.filter(f).length;
  // Empty filters are hidden, except the one in use, so it can be switched off.
  const btn = (key, text, n) => (n || key === "all" || state.filter === key
    ? `<button type="button" class="filter" data-filter="${key}" aria-pressed="${state.filter === key}">${text} <span>${n}</span></button>` : "");
  let html = `<p class="eyebrow">Status</p>` + btn("all", "All", all.length) +
    btn("pending", "Pending", count((i) => i.status === "pending" || i.status === "processing")) +
    btn("failed", "Failed", count((i) => i.status === "failed"));
  const kinds = Object.keys(KIND).map((k) => btn(k, KIND[k], count((i) => i.kind === k))).join("");
  if (kinds) html += `<p class="eyebrow">Verdict</p>` + kinds;
  const used = SOURCES.filter(([code]) => all.some((i) => i.source === code));
  if (used.length) html += `<p class="eyebrow">Source</p>` + used.map(([code, name]) => btn(code, name, count((i) => i.source === code))).join("");
  $("filters").innerHTML = html;
}

function passes(item) {
  const f = state.filter;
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
  let html = "", day = "";
  for (const it of items) {
    const d = dayLabel(it.added);
    if (d !== day) html += `<p class="eyebrow">${esc((day = d))}</p>`;
    if (it.status) {
      const word = { pending: "Pending", processing: "Processing…", failed: "Failed · open to retry" }[it.status];
      const shown = it.url ? it.url.replace(/^https?:\/\/(www\.)?/, "") : `Issue #${it.n}`;
      html += `<a class="row" href="${esc(it.issue)}" target="_blank" rel="noopener"><span class="row-title raw">${esc(shown)}</span><time>${hhmm(it.added)}</time><span class="row-meta"><span class="src">${esc(it.source)}</span><span class="${it.status}">${word}</span></span></a>`;
    } else {
      const kind = KIND[it.kind] ? `<b class="kind-${it.kind}">${KIND[it.kind]}</b> ` : "";
      html += `<a class="row" href="#/e/${it.n}" ${it.n === current ? 'aria-current="true"' : ""}><span class="row-title">${esc(it.title)}</span><time>${hhmm(it.added)}</time><span class="row-meta"><span class="src">${esc(it.source)}</span><span>${kind}${esc(it.verdict)}</span></span></a>`;
    }
  }
  $("log").innerHTML = html;
  $("log").querySelector("[aria-current]")?.scrollIntoView({ block: "nearest" });
}

async function renderEntry(n) {
  const box = $("entry");
  if (n == null) { box.innerHTML = `<p class="empty">${state.rows.length ? "Pick an entry." : "Entries show up here once your PC processes a link."}</p>`; return; }
  // no-cache: a reprocessed entry shows at once instead of after the 10-minute Pages cache
  const e = state.cache[n] || (state.cache[n] = await fetch(`entries/${n}.json`, { cache: "no-cache" }).then((r) => (r.ok ? r.json() : null)).catch(() => null));
  if (!e) { box.innerHTML = `<p class="empty">Couldn't load this entry.</p>`; return; }
  const ts = (t) => (t == null ? "" : `<a class="ts" href="${esc(safeUrl(atTime(e.url, e.source, t)))}" target="_blank" rel="noopener">${mmss(t)}</a>`);
  const v = e.verdict;
  const meta = [label(e.source), e.duration ? mmss(e.duration) : "", e.author, `${dayLabel(e.added)} ${hhmm(e.added)}`].filter(Boolean);
  let html = `<div class="entry-head">
    <h1>${esc(e.title)}</h1>
    <div class="entry-meta"><span>${meta.map(esc).join(" · ")}</span>
      <a class="btn-ghost" href="${esc(safeUrl(e.url))}" target="_blank" rel="noopener">Open original ${ICON.out}</a></div>
  </div>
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
  if (e.tools.length) {
    html += `<div class="tools"><span class="eyebrow">Tools</span>${e.tools
      .map((t) => (t.url ? `<a class="tag" href="${esc(safeUrl(t.url))}" target="_blank" rel="noopener" title="${esc(t.what)}">${esc(t.name)}</a>` : `<span class="tag" title="${esc(t.what)}">${esc(t.name)}</span>`)).join("")}</div>`;
  }
  if (e.note) html += `<p class="note">Your note: ${esc(e.note)}</p>`;
  box.innerHTML = html;
}

function render() {
  const m = location.hash.match(/^#\/e\/(\d+)/);
  const wide = matchMedia("(min-width: 1000px)").matches;
  const n = m ? +m[1] : wide && state.rows[0] ? state.rows[0].n : null;
  document.body.classList.toggle("view-entry", !!m);
  workerStatus();
  renderFilters();
  renderLog(n);
  renderEntry(n);
  if (m && !wide) scrollTo(0, 0);
}

// Adding a link = opening a filled-in GitHub issue; the PC worker picks it up from there.
function addLink(url, note) {
  url = findUrl(url) || url.trim();
  if (!/^https?:\/\//i.test(url)) return false;
  const body = note ? `${url}\n\n${note}` : url;
  window.open(`https://github.com/${REPO}/issues/new?title=${encodeURIComponent(url)}&body=${encodeURIComponent(body)}`, "_blank", "noopener");
  return true;
}

function openSheet(url = "") {
  $("sheet-url").value = url;
  $("sheet-note").value = "";
  showDetected();
  $("sheet").showModal();
}
function showDetected() {
  const url = findUrl($("sheet-url").value);
  $("sheet-detected").innerHTML = url ? `<span class="src">${esc(detect(url))}</span>${esc(label(detect(url)))}` : "";
}

$("filters").addEventListener("click", (ev) => {
  const b = ev.target.closest("[data-filter]");
  if (b) { state.filter = b.dataset.filter; render(); }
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
addEventListener("keydown", (ev) => { // j / k: next / previous entry in the list as filtered
  if ((ev.key !== "j" && ev.key !== "k") || ev.ctrlKey || ev.metaKey || ev.altKey || ev.target.closest?.("input, textarea, dialog")) return;
  const links = [...document.querySelectorAll('#log a[href^="#/e/"]')].map((a) => a.getAttribute("href"));
  const at = links.indexOf(document.querySelector("#log [aria-current]")?.getAttribute("href"));
  const next = links[at + (ev.key === "j" ? 1 : -1)] || links[at < 0 ? 0 : at];
  if (next) location.hash = next;
});
matchMedia("(min-width: 1000px)").addEventListener("change", render);
addEventListener("focus", load); // coming back from GitHub shows the new link

load();
if (shared) openSheet(shared);
