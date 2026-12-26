// Sort page. Talks only to the local server in worker/sorter.py.
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const LABEL = { remove: "Remove", keep: "Keep", export: "To Digest", shelf: "To Shelf", later: "Later" };
let cur = null;        // the playlist: {id, title, items, choice, later, sent}
let history = [];      // for Undo
let pinned = null;     // the video Undo brought back, shown before the queue
let saving = Promise.resolve();
let unsaved = false;   // a save failed: retry until one gets through, and warn before leaving
let retry = 0;

async function api(path, body) {
  const res = await fetch(path, body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function showError(msg) {
  $("error").textContent = msg || "";
  $("error").hidden = !msg;
}

function show(view) {
  for (const v of ["home", "sort", "review"]) $(v).hidden = v !== view;
}

function mmss(sec) {
  if (!sec) return "";
  sec = Math.round(sec);
  const h = Math.floor(sec / 3600), m = Math.floor(sec / 60) % 60, s = String(sec % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

const byId = (id) => cur.items.find((i) => i.id === id);
// Private or deleted since you saved it: YouTube no longer gives the title, so nothing to judge
const gone = (i) => /^\[(Private|Deleted|Unavailable) video\]$/.test(i.title);

function queue() {
  const later = new Set(cur.later);
  const open = cur.items.filter((i) => !cur.choice[i.id]);
  return [...open.filter((i) => !later.has(i.id)), ...cur.later.map(byId).filter((i) => i && !cur.choice[i.id])];
}

function current() {
  if (pinned && !cur.choice[pinned] && byId(pinned)) return byId(pinned);
  return queue()[0];
}

function counts() {
  const n = { remove: 0, keep: 0, export: 0, shelf: 0 };
  for (const c of Object.values(cur.choice)) n[c]++;
  return n;
}

const pending = () => { const n = counts(); return n.remove + n.export + n.shelf; };

// Bilibili items carry their own link, cover and dates; YouTube ones are built from the id.
const linkOf = (i) => i.url || `https://www.youtube.com/watch?v=${i.id}`;
const thumbOf = (i) => (i.thumb ? `${i.thumb}@672w_378h_1c.jpg` : `https://i.ytimg.com/vi/${i.id}/hq720.jpg`); // @…: Bilibili's resized copy
const day = (iso) => new Date(iso).toLocaleDateString([], { day: "numeric", month: "short", year: "numeric" });

// --- Home ---
async function home() {
  show("home");
  location.hash = "";
  const lists = await api("/api/lists");
  const state = (l) => [l.left ? `${l.left} of ${l.count} left` : l.pending ? "All sorted" : `Done · ${l.count} kept`, l.pending && `${l.pending} to send or remove`].filter(Boolean).join(" · ");
  const row = (l) => `<div class="list-row"><button class="list" data-id="${esc(l.id)}" type="button"><b>${esc(l.title)}</b><span>${state(l)}</span></button><button class="btn-ghost" data-check="${esc(l.id)}" type="button" aria-label="Check ${esc(l.title)} for new videos">Check for new</button></div>`;
  const isDone = (l) => !l.left && !l.pending;
  const done = lists.filter(isDone), active = lists.filter((l) => !isDone(l));
  // Finished lists fold away, not deleted: the file remembers which videos you kept, so loading again shows only new ones
  const unfolded = $("lists").querySelector("details")?.open;
  $("lists").innerHTML = lists.length
    ? active.map(row).join("") + (done.length ? `<details class="fold"${unfolded ? " open" : ""}><summary>Finished · ${done.length}</summary><div class="lists">${done.map(row).join("")}</div></details>` : "")
    : `<p class="empty">Paste a YouTube playlist or Bilibili favourites link above, or load a watch later list.</p>`;
}

$("quick").addEventListener("click", (ev) => {
  const b = ev.target.closest("[data-load]");
  if (!b) return;
  $("load-url").value = b.dataset.load;
  $("load-form").requestSubmit();
});

// Load a list again: your choices stay, videos added or removed on the site are picked up
async function checkNew(id, btn, view) {
  btn.disabled = true;
  btn.textContent = "Checking…";
  showError("");
  try {
    await saving;
    const had = new Set((await api(`/api/list?id=${encodeURIComponent(id)}`)).items.map((i) => i.id));
    const fresh = await api("/api/load", { url: id });
    const n = fresh.items.filter((i) => !had.has(i.id)).length;
    toast(n ? `${n} new in ${fresh.title}` : `Nothing new in ${fresh.title}`, false, 3000);
    if ($(view).hidden) return; // you went elsewhere meanwhile
    if (view === "home" && !n) await home();
    else open(fresh);
  } catch (e) {
    showError(e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = "Check for new";
  }
}

$("lists").addEventListener("click", async (ev) => {
  const check = ev.target.closest("[data-check]");
  if (check) return checkNew(check.dataset.check, check, "home");
  const b = ev.target.closest(".list");
  if (b) api(`/api/list?id=${encodeURIComponent(b.dataset.id)}`).then(open).catch((e) => showError(e.message));
});

$("load-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const btn = ev.target.querySelector("button");
  btn.disabled = true;
  btn.textContent = "Loading…";
  showError("");
  try {
    open(await api("/api/load", { url: $("load-url").value }));
    $("load-url").value = "";
  } catch (e) {
    showError(e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = "Load";
  }
});

function open(state) {
  cur = state;
  history = [];
  pinned = null;
  $("apply-status").textContent = $("review-lists").textContent = ""; // about the list open before
  location.hash = cur.id;
  renderSort();
  return Promise.resolve();
}

// --- Sorting ---
function renderSort() {
  const item = current();
  if (!item) return review();
  show("sort");
  const total = cur.items.length, sorted = total - queue().length, later = queue().filter((i) => cur.later.includes(i.id)).length;
  $("apply-status").textContent = ""; // from an earlier send
  $("list-title").textContent = cur.title;
  $("counts").innerHTML = `<b>${sorted}</b> of ${total} sorted${later ? ` · ${later} for later` : ""}`;
  Object.assign($("progress"), { max: total, value: sorted });
  const url = linkOf(item);
  $("card").innerHTML = `
    <a class="thumb" href="${url}" target="_blank" rel="noopener">
      <img src="${esc(thumbOf(item))}" alt="" referrerpolicy="no-referrer"${item.thumb ? "" : ` onerror="this.onerror=null;this.src='https://i.ytimg.com/vi/${esc(item.id)}/mqdefault.jpg'"`}>
      ${item.duration ? `<span class="dur">${mmss(item.duration)}</span>` : ""}
    </a>
    <h2><a href="${url}" target="_blank" rel="noopener">${esc(item.title)}</a></h2>
    <p class="muted byline"><img class="avatar" id="avatar" alt="" referrerpolicy="no-referrer" hidden><span>${esc(item.channel)}<span id="posted"></span>${cur.later.includes(item.id) ? ` · <span class="kind-skim">Seen before</span>` : ""}</span></p>`;
  const next = queue().find((i) => i.id !== item.id);
  if (next) Object.assign(new Image(), { referrerPolicy: "no-referrer", src: thumbOf(next) });
  showMeta(item);
  if (next && !next.posted) meta(next.id);
  $("to-review").textContent = pending() ? `Review · ${pending()}` : "Review";
  $("undo").disabled = !history.length;
  const last = history.at(-1);
  $("last").innerHTML = last ? `<b class="c-${last.choice}">${LABEL[last.choice]}:</b> ${esc(last.what)}` : "";
  const goneLeft = queue().filter(gone).length;
  $("drop-gone").hidden = !goneLeft;
  $("drop-gone").textContent = `Remove ${goneLeft} unavailable`;
}

// Post date and channel picture: not in the playlist listing, so the server looks each one up once.
const metas = {};
function meta(vid) {
  return (metas[vid] ||= api(`/api/meta?id=${encodeURIComponent(cur.id)}&v=${encodeURIComponent(vid)}`).catch(() => ({})));
}
async function showMeta(item) {
  const m = item.posted || item.avatar ? item : await meta(item.id); // Bilibili lists include them
  if (current()?.id !== item.id) return; // moved on meanwhile
  if (m.avatar) Object.assign($("avatar"), { src: m.avatar, hidden: false });
  $("posted").textContent = [m.posted && day(m.posted), item.added && `added ${day(item.added)}`].filter(Boolean).map((s) => ` · ${s}`).join("");
}

let toastTimer = 0;
function toast(msg, bad, ms) {
  Object.assign($("toast"), { textContent: msg, hidden: false });
  $("toast").classList.toggle("bad", !!bad);
  clearTimeout(toastTimer);
  if (ms) toastTimer = setTimeout(() => ($("toast").hidden = true), ms);
}

// Every save sends the whole sort, so the first one that gets through after a failure saves everything.
function save() {
  const body = { id: cur.id, choice: cur.choice, later: cur.later };
  saving = saving.then(() => api("/api/save", body)).then(() => {
    if (unsaved) toast("Saved.", false, 2500);
    unsaved = false;
  }).catch((e) => {
    unsaved = true;
    toast(`Not saved: ${e.message} Retrying…`, true);
    clearTimeout(retry);
    retry = setTimeout(save, 5000);
  });
}
addEventListener("beforeunload", (e) => { if (unsaved) e.preventDefault(); });

function decide(choice) {
  const item = current();
  if (!item) return;
  history.push({ prev: { [item.id]: cur.choice[item.id] }, later: [...cur.later], pin: item.id, choice, what: item.title });
  if (choice === "later") cur.later = [...cur.later.filter((id) => id !== item.id), item.id];
  else cur.choice[item.id] = choice;
  pinned = null;
  save();
  renderSort();
}

function undo() {
  const h = history.pop();
  if (!h) return;
  for (const [id, choice] of Object.entries(h.prev)) {
    if (choice) cur.choice[id] = choice;
    else delete cur.choice[id];
  }
  cur.later = h.later;
  pinned = h.pin;
  save();
  renderSort();
}

document.querySelector(".choices").addEventListener("click", (ev) => {
  const b = ev.target.closest(".choice");
  if (b) decide(b.dataset.choice);
});
$("undo").addEventListener("click", undo);
$("to-review").addEventListener("click", review);
$("sync").addEventListener("click", (ev) => checkNew(cur.id, ev.currentTarget, "sort"));
$("drop-gone").addEventListener("click", () => {
  const items = queue().filter(gone);
  history.push({ prev: Object.fromEntries(items.map((i) => [i.id, undefined])), later: [...cur.later], pin: null, choice: "remove", what: `${items.length} unavailable` }); // one Undo puts them all back
  for (const i of items) cur.choice[i.id] = "remove";
  pinned = null;
  save();
  renderSort();
});
$("back-sort").addEventListener("click", () => (current() ? renderSort() : null));

document.addEventListener("keydown", (ev) => {
  if (ev.target.closest?.("input, textarea") || ev.altKey || ev.metaKey) return;
  if (!$("sort").hidden && !ev.ctrlKey) {
    const choice = { 1: "remove", 2: "keep", 3: "export", 4: "shelf", 5: "later" }[ev.key];
    if (choice) return decide(choice);
  }
  if ((ev.key === "z" || ev.key === "Z") && (!$("sort").hidden || ev.ctrlKey)) {
    ev.preventDefault();
    undo();
  }
});

// --- Review and apply ---
// Each group has its own button: send now, think about the rest later. Nothing leaves before a button is pressed.
function review() {
  show("review");
  const left = queue().length;
  $("back-sort").hidden = !left;
  $("review-of").textContent = `${cur.title}${left ? ` · ${left} not sorted yet` : ""}`;
  const group = (choice) => cur.items.filter((i) => cur.choice[i.id] === choice);
  const rows = (items) => `<ul>${items.map((i) => `<li><span><a href="${esc(linkOf(i))}" target="_blank" rel="noopener">${esc(i.title)}</a> <span class="muted">${esc(i.channel)}</span></span><button class="link-btn" data-undo="${esc(i.id)}" type="button">Sort again</button></li>`).join("")}</ul>`;
  const section = (choice, items, button, body = rows(items)) => (items.length ? `<section><div class="group-head"><h2>${LABEL[choice]} · ${items.length}</h2>${button}</div>${body}</section>` : "");
  const toDigest = group("export"), toShelf = group("shelf"), toRemove = group("remove"), kept = group("keep");
  const sent = toRemove.filter((i) => cur.sent?.includes(i.id)), unwanted = toRemove.filter((i) => !cur.sent?.includes(i.id));
  const part = (name, items) => (items.length ? `<h3>${name} · ${items.length}</h3>${rows(items)}` : "");
  const unfolded = $("review-lists").querySelector(".keeping")?.open;
  $("review-lists").innerHTML =
    section("export", toDigest, `<button class="btn" data-run="digest" type="button">Send to the Digest</button>`) +
    section("shelf", toShelf, `<button class="btn" data-run="shelf" type="button">Send to the Shelf</button>`) +
    section("remove", toRemove, `<button class="btn-ghost c-remove" data-run="remove" type="button">Remove from ${esc(cur.title)}</button>`,
      sent.length ? part("Already sent", sent) + part("Not wanted", unwanted) : rows(toRemove)) +
    (pending() ? "" : `<p class="none">${left ? "Nothing to send or remove yet." : `All done. <button class="btn-ghost" data-check type="button">Check for new</button>`}</p>`) +
    (kept.length ? `<details class="fold keeping"${unfolded ? " open" : ""}><summary>Keeping · ${kept.length}</summary>${rows(kept)}</details>` : "");
  $("mark-sent").hidden = !(toDigest.length || toShelf.length);
  $("mark-label").textContent = `After sending, mark the videos for removal from ${cur.title}`;
}

// What happened to the sent videos in the playlist itself
const afterSend = (marked) => (marked ? "Now marked for removal." : `Kept in ${esc(cur.title)}.`);

$("review-lists").addEventListener("click", (ev) => {
  const act = ev.target.closest("[data-run]"), check = ev.target.closest("[data-check]");
  if (act) return { digest: sendDigest, shelf: sendShelf, remove: removeMarked }[act.dataset.run]();
  if (check) return checkNew(cur.id, check, "review");
  const b = ev.target.closest("[data-undo]");
  if (!b) return;
  delete cur.choice[b.dataset.undo];
  save();
  review();
});

// One button's work: buttons off meanwhile; afterwards the list is read again and the review redrawn.
async function run(work) {
  for (const b of document.querySelectorAll("#review button")) b.disabled = true;
  showError("");
  scrollTo(0, 0); // progress and result show at the top
  try {
    await saving;
    $("apply-status").innerHTML = await work($("apply-status"));
  } catch (e) {
    showError(e.message);
    $("apply-status").innerHTML = `Stopped. Sorting is saved; press the button again to retry. ${$("apply-status").dataset.saved || ""}`;
  }
  $("apply-status").dataset.saved = "";
  cur = await api(`/api/list?id=${encodeURIComponent(cur.id)}`).catch(() => cur);
  $("back-sort").disabled = false;
  review();
}

const sendDigest = () => run(async (status) => {
  const mark = $("remove-exported").checked;
  const res = await api("/api/apply", { id: cur.id }); // backs the list up and writes the export file
  status.dataset.saved = `Download links: ${download(res.items, "txt")} ${download(res.items, "json")}`;
  let sent = 0, dup = 0;
  for (const item of res.items) { // each is marked only once its issue exists: a stop midway re-sends the rest next time
    status.textContent = `Sending ${sent + 1} of ${res.items.length} to the Digest…`;
    const r = await api("/api/send", { id: cur.id, video: item.id, removeExported: mark });
    sent++;
    if (r.dup) dup++;
  }
  return [sent > dup && `Added ${sent - dup} to the Digest queue.`, dup && `${dup} already in the Digest.`,
    afterSend(mark), status.dataset.saved].filter(Boolean).join(" ");
});

const sendShelf = () => run(async (status) => {
  status.textContent = `Putting ${counts().shelf} on the Shelf…`; // thumbnails are copied, so a few seconds
  const mark = $("remove-exported").checked;
  const r = await api("/api/send-shelf", { id: cur.id, removeSent: mark });
  return [r.added.length && `Added ${r.added.length} to the Shelf.`, r.dup.length && `${r.dup.length} already on the Shelf.`, afterSend(mark), `<a href="/digest/shelf/">Open the Shelf</a>`].filter(Boolean).join(" ");
});

function removeMarked() {
  const rm = counts().remove, sent = cur.items.filter((i) => cur.choice[i.id] === "remove" && cur.sent?.includes(i.id)).length;
  if (!confirm(`Remove ${rm} video${rm > 1 ? "s" : ""} from ${cur.title}${sent ? ` (${sent} already sent, ${rm - sent} not wanted)` : ""}? The list is backed up first, but this can't be undone.`)) return;
  run(async (status) => {
    const res = await api("/api/apply", { id: cur.id }); // the backup
    let done = 0, failed = 0;
    const BATCH = 50; // REMOVE_BATCH in sorter.py: one YouTube request each
    for (let i = 0; i < res.remove.length; i += BATCH) {
      const videos = res.remove.slice(i, i + BATCH);
      status.textContent = `Removing ${i + 1}–${i + videos.length} of ${res.remove.length}…`;
      const r = await api("/api/remove", { id: cur.id, videos });
      done += r.removed.length;
      failed += r.failed.length;
      if (i + BATCH < res.remove.length) await new Promise((r) => setTimeout(r, 1000)); // a pause between requests
    }
    return [done && `Removed ${done} from ${esc(cur.title)}.`, failed && `<span class="c-remove">${failed} failed: press Remove to try again.</span>`, `<details class="fold"><summary>Backup</summary><code>${esc(res.backup)}</code></details>`].filter(Boolean).join(" ");
  });
}

function download(items, ext) {
  const text = ext === "json" ? JSON.stringify(items, null, 1) : items.map((i) => i.url).join("\n") + "\n";
  const href = URL.createObjectURL(new Blob([text], { type: ext === "json" ? "application/json" : "text/plain" }));
  const stamp = new Date().toLocaleString("sv").slice(0, 16).replace(":", ""); // local "2026-12-13 2132"
  return `<a class="link-btn" href="${href}" download="${esc(cur.title)} export ${stamp}.${ext}">.${ext}</a>`;
}

// --- YouTube login ---
// Firefox: log in to YouTube in a popup of this browser; the server reads Firefox's own cookies.
// Chrome and Edge encrypt their cookies, so there the server opens a separate window and reads that instead.
let status = {};
let popup = null, popupClosedAt = 0;

async function loginStatus() {
  const s = status = await api("/api/login");
  const busy = s.state === "waiting" || s.state === "reading";
  if (popup?.closed && !popupClosedAt) popupClosedAt = Date.now();
  const waiting = popup && !s.loggedIn && (!popup.closed || Date.now() - popupClosedAt < 15000); // Firefox may save the login a moment late
  if (popup && s.loggedIn) { popup.close(); popup = null; }
  const btn = $("login");
  btn.hidden = s.loggedIn && s.source === "firefox" && s.firefox;
  btn.className = s.loggedIn && !busy ? "link-btn" : "btn-ghost";
  btn.textContent = s.loggedIn ? "Log in again" : "Log in to YouTube";
  btn.disabled = busy || waiting;
  $("login-status").textContent = waiting ? "Log in in the popup…"
    : busy || s.state === "error" ? s.message
    : s.loggedIn ? (s.source === "firefox" ? "Using your Firefox login" : "Logged in") : "";
  if (s.loggedIn && $("error").textContent.includes("login")) showError("");
  if (busy || waiting) setTimeout(() => loginStatus().catch(() => {}), 2000);
  else popup = null;
}

$("login").addEventListener("click", () => {
  if (status.firefox) {
    popup = window.open(status.loginUrl, "ytlogin", "popup,width=520,height=720");
    popupClosedAt = 0;
    loginStatus().catch((e) => showError(e.message));
  } else {
    api("/api/login", {}).then(loginStatus).catch((e) => showError(e.message));
  }
});
loginStatus().catch(() => {});

// --- Start ---
(async () => {
  try {
    const id = decodeURIComponent(location.hash.slice(1));
    if (id) open(await api(`/api/list?id=${encodeURIComponent(id)}`));
    else await home();
  } catch (e) {
    showError(e.message);
    home().catch(() => {});
  }
})();
document.querySelector(".app-link[aria-current]").addEventListener("click", (ev) => {
  ev.preventDefault();
  showError("");
  home().catch((e) => showError(e.message));
});
