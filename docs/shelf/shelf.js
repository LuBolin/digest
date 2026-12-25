// Shelf page: a space to pan and zoom. Each group is a circle of bubbles (thumbnail + title); one more circle
// holds what is in no group and, on your PC, another is the Bin. The data is private: it comes from the worker on your PC, where you can also add, move
// and remove, or from the shelf-data repo with this device's token. Circle positions are saved with the data; each
// bubble's place inside its circle is kept in this browser.
const S = { items: [], groups: [], places: {}, waiting: [], digested: new Map(), editable: false, locked: "", picked: null,
  sel: new Map(), boxing: false }; // sel: several bubbles, item id -> the circle it was picked in
const ROW = 48, GAP = 8; // world px: a line of words takes one row, a picture three
const space = $("space"), world = $("world");
const itemOf = (id) => S.items.find((i) => i.id === id);
const groupOf = (id) => S.groups.find((g) => String(g.id) === String(id));
const KIND = { SEARCH: "Search", TEXT: "Text", IMG: "Picture" }; // besides the sites in common.js
function nameOf(i) {
  if (i.title || !i.url) return i.title || KIND[i.source];
  const u = new URL(i.url); // the site gave no title: the end of its address reads best, .../wiki/Marching_cubes
  let end = u.pathname.split("/").filter(Boolean).pop() || "";
  try { end = decodeURIComponent(end); } catch {}
  return end.replace(/\.\w{2,5}$/, "").replace(/[-_+]+/g, " ").trim() || u.hostname;
}
const count = (n, one = "bubble", many = "bubbles") => `${n} ${n === 1 ? one : many}`;
const live = (ids) => ids.map(itemOf).filter((i) => i && !i.gone);

// --- Data ---
let version = 0; // bumped by every newer copy of the shelf, so a slow load doesn't put an older one back

async function load() {
  const seen = version;
  let s = null;
  if (document.body.classList.contains("is-owner") && matchMedia("(pointer: fine)").matches) {
    try {
      const r = await fetch(`${LOCAL}/api/shelf`, { signal: AbortSignal.timeout(2000) });
      if (r.ok) s = await r.json();
    } catch {}
  }
  S.editable = !!s;
  S.locked = "";
  if (!s && !token()) S.locked = "This Shelf is private. To see it here, set up a token on this device.";
  const [mine, rows, issues] = await Promise.all([
    s || S.locked ? s : shelfFile("shelf.json").then((r) => {
      if (r.ok) return r.json();
      S.locked = [401, 403, 404].includes(r.status) ? "This device's token can't read the Shelf. Set up a new one." : `GitHub answered ${r.status}. Try again later.`;
    }).catch(() => { S.locked = "Can't reach GitHub."; }),
    fetch("../data/index.json", { cache: "no-cache" }).then((r) => (r.ok ? r.json() : [])).catch(() => []),
    !token() ? [] : fetch(`https://api.github.com/repos/${SHELF_REPO}/issues?state=open&creator=${OWNER}&per_page=100`,
      { headers: { Authorization: `Bearer ${token()}` }, cache: "no-cache" }).then((r) => (r.ok ? r.json() : [])).catch(() => []),
  ]);
  while (gesture) await new Promise((done) => setTimeout(done, 200)); // redrawing now would drop what is being dragged
  if (seen === version) setShelf(mine || {});
  S.digested = new Map(rows.map((r) => [r.key, r.n]));
  S.waiting = issues.map((i) => i.title.replace(/^https?:\/\/(www\.)?/, "").slice(0, 50));
  render();
  if (!view || !onScreen()) fit(); // first visit, or a saved view from a different window size
}

const onScreen = () => circles.some((c) => {
  const x = c.x * view.k + view.x, y = c.y * view.k + view.y, r = c.r * view.k;
  return x + r > 0 && x - r < innerWidth && y + r > 0 && y - r < innerHeight;
});

function setShelf(s) {
  version++;
  S.items = s.items || [];
  S.groups = s.groups || [];
  S.places = s.places || {};
  for (const id of S.sel.keys()) if (!itemOf(id)) S.sel.delete(id);
  clearTimeout(S.timer);
  if (S.editable && looking()) S.timer = setTimeout(refresh, 2000); // titles and thumbnails fill in as the PC finds them
}
const looking = () => S.items.filter((i) => "look" in i && !i.gone).length;

let refreshing = false;
async function refresh() {
  if (refreshing || !S.editable) return;
  if (gesture) { S.timer = setTimeout(refresh, 500); return; } // redrawing now would drop what is being dragged
  refreshing = true;
  const seen = version;
  try {
    const s = await (await fetch(`${LOCAL}/api/shelf`)).json();
    if (gesture || seen !== version) S.timer = setTimeout(refresh, 500);
    else { setShelf(s); render(); }
  } catch {}
  refreshing = false;
}

// An edit through the worker; the reply is the whole new shelf. Returns it, or null after showing what went wrong.
async function edit(action, body) {
  try {
    const s = await localPost(`/api/shelf/${action}`, body);
    setShelf(s);
    render();
    return s;
  } catch (e) {
    toast(failure(e));
    render(); // what was dragged goes back
    return null;
  }
}

// --- Layout: circles and the bubbles in them, in world px ---
// Words are one line, as wide as they need up to a limit; a picture has its title under it.
const ink = document.createElement("canvas").getContext("2d");
const FONT = '700 22px Lato, "Noto Sans SC", sans-serif'; // as .words in shelf.css
const NAME = '52px "ZCOOL KuaiLe", "Noto Sans SC", sans-serif'; // .circle-name at its largest, zoomed out
function wordsOf(i) { // a picture without a title needs none
  const image = i.thumb && (i.source === "IMG" || /\.(png|jpe?g|gif|webp|avif)$/i.test(new URL(i.url).pathname));
  return (image ? i.title : nameOf(i)).slice(0, 160);
}
const widths = new Map();
function measured(font, words) {
  const key = font + words;
  if (!widths.has(key)) { ink.font = font; widths.set(key, ink.measureText(words).width); }
  return widths.get(key);
}
const widthOf = (i) => (i.thumb ? 170 : Math.min(300, Math.ceil(measured(FONT, wordsOf(i).replace(/\s+/g, " "))) + 42)); // 42: the round ends

// A circle is rows of seats that fill from the middle out. A seat is {i, w, side, x, row}; side: rows it takes above and
// below its own. Seats keep their row and order, so taking one out or putting one in moves only its neighbours.
const seats = JSON.parse(localStorage.getItem("shelfSeats") || "{}"); // circle -> {item id: [x, row]}
const reach = (s) => Math.hypot(Math.abs(s.x) + s.w / 2, (Math.abs(s.row) + s.side + 0.5) * ROW); // from the middle to its far corner
function edges(rows, row, side) { // [left, right] of what these rows hold
  let l = Infinity, r = -Infinity;
  for (let k = row - side; k <= row + side; k++) if (rows.has(k)) { l = Math.min(l, rows.get(k)[0]); r = Math.max(r, rows.get(k)[1]); }
  return l > r ? null : [l, r];
}
function sit(rows, s) {
  for (let k = s.row - s.side; k <= s.row + s.side; k++) {
    const [l, r] = rows.get(k) || [Infinity, -Infinity];
    rows.set(k, [Math.min(l, s.x - s.w / 2), Math.max(r, s.x + s.w / 2)]);
  }
  return s;
}
// Close the gaps: every seat as near the middle as its row and order allow
function settle(list) {
  for (let n = 0; n < 8; n++) { // once is nearly always enough; a picture ties three rows together
    const rows = new Map();
    const next = [...list].sort((a, b) => Math.abs(a.x) - Math.abs(b.x)).map((s) => {
      const e = edges(rows, s.row, s.side);
      return sit(rows, { ...s, x: !e ? 0 : s.x < 0 ? e[0] - GAP - s.w / 2 : e[1] + GAP + s.w / 2 });
    });
    const was = new Map(list.map((s) => [s.i.id, s.x]));
    list = next;
    if (next.every((s) => Math.abs(s.x - was.get(s.i.id)) < 0.5)) break;
  }
  return list;
}
// The row end that keeps the circle smallest
function nearest(rows, s) {
  let best = null;
  for (let n = 0; !best || (n + s.side + 0.5) * ROW < best.d; n++) { // rows further out can't be nearer
    for (const row of n ? [-n, n] : [0]) {
      const e = edges(rows, row, s.side);
      for (const x of e ? [e[1] + GAP + s.w / 2, e[0] - GAP - s.w / 2] : [0]) {
        const d = reach({ ...s, x, row });
        if (!best || d < best.d) best = { d, x, row };
      }
    }
  }
  return { ...s, x: best.x, row: best.row };
}
const seatOf = (i) => ({ i, w: widthOf(i), side: i.thumb ? 1 : 0 });
// Room for a guest right where it is: what it touches moves aside, and what that touches
function part(list, guest) {
  const out = [];
  for (const way of [1, -1]) {
    const rows = new Map();
    sit(rows, guest);
    for (const s of list.filter((s) => (s.x >= guest.x) === way > 0).sort((a, b) => way * (a.x - b.x))) {
      const e = edges(rows, s.row, s.side);
      const x = !e ? s.x : way > 0 ? Math.max(s.x, e[1] + GAP + s.w / 2) : Math.min(s.x, e[0] - GAP - s.w / 2);
      if (x !== s.x) sit(rows, { ...s, x }); // what didn't move pushes nothing
      out.push({ ...s, x });
    }
  }
  return [...out, guest];
}
// The circle's seats. While dragging: without the ids in `out`; nothing is remembered.
function arrange(c, out) {
  const mine = (seats[c.key] ||= {});
  const all = c.items.filter((i) => !out?.has(i.id)).map((i) => ({ ...seatOf(i), x: mine[i.id]?.[0], row: mine[i.id]?.[1] }));
  let list = settle(all.filter((s) => s.row !== undefined));
  if (out) return list;
  const rows = new Map();
  for (const s of list) sit(rows, s);
  for (const s of all) if (s.row === undefined) list.push(sit(rows, nearest(rows, s)));
  for (let n = 0; n < 60 && list.length > 1; n++) { // keep it round: the furthest out moves in when there is clearly room
    const far = list.reduce((a, b) => (reach(b) > reach(a) ? b : a)), rest = settle(list.filter((s) => s !== far)), held = new Map();
    for (const s of rest) sit(held, s);
    const better = nearest(held, far);
    if (reach(better) > reach(far) - ROW) break;
    list = [...rest, better];
  }
  list = settle(list);
  for (const s of list) mine[s.i.id] = [Math.round(s.x), s.row];
  return list;
}
const radius = (list) => Math.max(110, ...list.map((s) => reach(s) + 30));

// Circles that overlap push each other apart, the smaller one more. Names (above) and Clear bin (below) need room too.
function push(circles, still) { // still: the key of one that stays put
  for (let round = 0, hit = true; hit && round < 200; round++) {
    hit = false;
    for (const [n, a] of circles.entries()) for (const b of circles.slice(n + 1)) {
      const dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy), [ux, uy] = d ? [dx / d, dy / d] : [1, 0];
      const gap = a.wide + b.wide + 40 + 60 * Math.abs(uy) - d;
      if (gap < 1) continue;
      hit = true;
      const share = a.key === still ? 0 : b.key === still ? 1 : b.r ** 2 / (a.r ** 2 + b.r ** 2);
      a.x -= ux * gap * share; a.y -= uy * gap * share;
      b.x += ux * gap * (1 - share); b.y += uy * gap * (1 - share);
    }
  }
  return circles;
}

function layout() {
  const inGroup = new Set(S.groups.flatMap((g) => g.items));
  const circles = [{ key: "loose", name: "Not in a group", items: S.items.filter((i) => !i.gone && !inGroup.has(i.id)) },
    ...S.groups.map((g) => ({ key: String(g.id), name: g.name, items: live(g.items) })),
    ...(S.editable ? [{ key: "bin", name: "Bin", items: S.items.filter((i) => i.gone) }] : [])];
  let x = null, y = 0;
  for (const c of circles) {
    c.items.sort((a, b) => b.added.localeCompare(a.added)); // newest in the middle
    c.seats = arrange(c);
    c.r = radius(c.seats);
    c.wide = Math.max(c.r, measured(NAME, `${c.name} ${c.items.length}`) / 2 + 20); // a small circle can be narrower than its name
    const saved = S.places[c.key];
    if (saved) [c.x, c.y] = saved;
    else { // not placed yet: in a row to the right of the one before
      c.x = x === null ? 0 : x + c.r;
      c.y = y;
    }
    x = c.x + c.r + 80;
    y = c.y;
  }
  if (S.items.length) { // forget the places of what is gone for good
    for (const mine of Object.values(seats)) for (const id of Object.keys(mine)) if (!itemOf(+id)) delete mine[id];
    localStorage.setItem("shelfSeats", JSON.stringify(seats));
  }
  return push(circles);
}

// --- Pictures: private too, so an <img> can't point at them. Fetched a few at a time into blob URLs; a device with a
// token keeps them (a name always means the same picture), so each is fetched from GitHub once.
const pics = new Map(), wanted = []; // name -> blob URL, "" until it's here
let fetching = 0;
async function picBlob(name) {
  if (S.editable) {
    const r = await fetch(`${LOCAL}/api/shelf/pics/${name}`);
    if (!r.ok) throw new Error(r.status);
    return r.blob();
  }
  const kept = await caches.open("shelf-pics");
  let r = await kept.match(`/${name}`);
  if (!r) {
    r = await shelfFile(`pics/${name}`);
    if (!r.ok) throw new Error(r.status);
    await kept.put(`/${name}`, r.clone());
  }
  return new Blob([await r.arrayBuffer()], { type: "image/jpeg" });
}
async function fetchPics() {
  if (fetching >= 8 || !wanted.length) return;
  fetching++;
  const name = wanted.shift();
  try {
    pics.set(name, URL.createObjectURL(await picBlob(name)));
    for (const el of document.querySelectorAll(`img[data-pic="${name}"]`)) el.src = pics.get(name);
  } catch {
    pics.delete(name); // asked for again at the next redraw
  }
  fetching--;
  fetchPics();
}
function img(name, alt = "") {
  if (!pics.has(name)) { pics.set(name, ""); wanted.push(name); fetchPics(); }
  return `<img data-pic="${esc(name)}"${pics.get(name) ? ` src="${pics.get(name)}"` : ""} alt="${esc(alt)}" draggable="false">`;
}

let circles = [];
function render() {
  const was = new Map(); // where everything shows now, to glide from there
  if (view) for (const el of world.querySelectorAll(".bubble, .circle > *")) {
    const p = el.getBoundingClientRect(), at = [...toWorld(p.x + p.width / 2, p.y + p.height / 2), p.width / view.k];
    was.set(partOf(el), at);
    if (el.classList.contains("dragging")) was.set(+el.dataset.id, at);
  }
  circles = layout();
  world.innerHTML = circles.map((c) => `<section class="circle ${groupOf(c.key) ? "" : c.key}" data-key="${c.key}" style="left:${c.x}px;top:${c.y}px">
    <div class="ring" style="width:${2 * c.r}px;height:${2 * c.r}px"></div>
    <button type="button" class="circle-name" data-group="${c.key}" style="top:${-c.r}px"${S.picked === `g${c.key}` ? ' aria-pressed="true"' : ""}>${esc(c.name)} <span>${c.items.length}</span></button>
    ${c.seats.map((s) => bubble(s, c)).join("")}
    ${c.items.length ? "" : `<p class="circle-empty">${c.key === "loose" ? empty() : c.key === "bin" ? "Drag bubbles here to remove them." : S.editable ? "Drag bubbles here." : "Empty."}</p>`}
    ${c.key === "bin" ? `<button type="button" class="clear-bin" data-clear-bin style="top:${c.r}px"${c.items.length ? "" : " disabled"}>Clear bin</button>` : ""}
  </section>`).join("");
  glide(was);
  $("notes").innerHTML = [
    S.editable && looking() && `Looking up ${count(looking(), "link", "links")}…`,
    S.waiting.length && `${S.waiting.length} waiting for your PC: ${S.waiting.slice(0, 5).map(esc).join(", ")}${S.waiting.length > 5 ? "…" : ""}`,
  ].filter(Boolean).join("<br>");
  $("where").textContent = S.editable ? "Editing on this PC" : "";
  for (const el of document.querySelectorAll("[data-new-group], [data-select]")) el.hidden = !S.editable;
  renderPanel();
}

const partOf = (el) => (el.dataset.id ? `${el.dataset.from}:${el.dataset.id}` : `${el.parentNode.dataset.key} ${el.classList[0]}`);
function glide(was) {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const how = { duration: 300, easing: "ease-out" }, moves = [];
  for (const el of world.querySelectorAll(".bubble, .circle > *")) { // measure them all first, then start
    const old = was.get(+el.dataset.id) || was.get(partOf(el));
    if (!old) continue;
    const p = el.getBoundingClientRect(), [x, y] = toWorld(p.x + p.width / 2, p.y + p.height / 2);
    if (Math.hypot(old[0] - x, old[1] - y) > 1) moves.push([el, { translate: [`${old[0] - x}px ${old[1] - y}px`, "0px 0px"] }]);
    const size = [`${old[2]}px`, `${p.width / view.k}px`];
    if (el.className === "ring" && size[0] !== size[1]) moves.push([el, { width: size, height: size }]);
  }
  for (const [el, frames] of moves) el.animate(frames, how);
}
function shown(c) { // a circle's elements
  if (!c.shown) {
    const section = world.querySelector(`.circle[data-key="${c.key}"]`);
    c.shown = { section, bubbles: new Map([...section.querySelectorAll(".bubble")].map((el) => [+el.dataset.id, el])) };
  }
  return c.shown;
}

const empty = () => (S.locked ? `${S.locked}<br><button type="button" class="btn" data-token>Set up token</button>`
  : S.items.some((i) => !i.gone) ? "Everything is in a group." : "Nothing here yet. Paste links, text or pictures, or send videos here from Sort.");

function bubble({ i, w, x, row }, c) {
  const on = S.sel.size ? S.sel.has(i.id) : S.picked === `i${i.id}`, words = esc(wordsOf(i));
  return `<button type="button" class="bubble${i.thumb ? " has-pic" : ""}" data-id="${i.id}" data-from="${c.key}" style="left:${x}px;top:${row * ROW}px;width:${w}px"${on ? ' aria-pressed="true"' : ""} title="${esc(nameOf(i).slice(0, 300))}">
    ${i.thumb ? `<span class="bubble-pic">${img(i.thumb)}</span>${words && `<span class="bubble-title">${words}</span>`}` : `<span class="words">${words}</span>`}</button>`;
}

// --- The panel: what you picked ---
function renderPanel() {
  const el = $("panel");
  const kind = S.picked?.[0], id = S.picked?.slice(1);
  if (S.sel.size) {
    const binned = [...S.sel.keys()].every((id) => itemOf(id).gone);
    el.innerHTML = `<button type="button" class="link-btn spanel-x" data-close aria-label="Clear the selection">×</button>
      <p class="eyebrow">Selected</p><h2 class="spanel-name">${count(S.sel.size)}</h2>
      <p class="muted">Drag any of them into a circle to move them all.</p>
      <div class="spanel-tools"><button type="button" class="btn-ghost" data-group-them>New group with ${S.sel.size === 1 ? "it" : "them"}</button>
        ${binned ? `<button type="button" class="btn-ghost" data-restore>Put back</button>` : `<button type="button" class="link-btn danger" data-trash>Remove</button>`}</div>`;
  } else if (kind === "i" && itemOf(+id)) {
    const i = itemOf(+id), n = S.digested.get(i.key);
    const pic = i.image || i.thumb, link = (cls, inner) => (i.url ? `<a class="${cls}" href="${esc(safeUrl(i.url))}" target="_blank" rel="noopener">${inner}</a>` : `<div class="${cls}">${inner}</div>`);
    const groups = S.groups.filter((g) => g.items.includes(i.id));
    const meta = [KIND[i.source] || label(i.source), i.duration ? mmss(i.duration) : "", i.author].filter(Boolean).map(esc).join(" · ");
    el.innerHTML = `<button type="button" class="link-btn spanel-x" data-close aria-label="Close">×</button>
      ${pic ? link(`spanel-pic${i.image ? " whole" : ""}`, img(pic, i.title)) : ""}
      ${i.source === "IMG" && !i.title ? "" : link("spanel-title", esc(nameOf(i)))}
      <p class="muted spanel-meta">${meta}</p>
      ${groups.length ? `<p class="spanel-groups">${groups.map((g) => `<span class="chip">${esc(g.name)}</span>`).join("")}</p>` : ""}
      <div class="spanel-tools">
        ${i.url ? `<a class="btn" href="${esc(safeUrl(i.url))}" target="_blank" rel="noopener">Open ${ICON.out}</a>` : ""}
        ${n ? `<a class="btn-ghost" href="../#/e/${n}">Digested</a>` : S.editable && !i.gone && !KIND[i.source] ? `<button type="button" class="btn-ghost" data-digest>Digest it</button>` : ""}
        ${!S.editable ? "" : i.gone ? `<button type="button" class="btn-ghost" data-restore>Put back</button>` : `<button type="button" class="link-btn danger" data-trash>Remove</button>`}
      </div>`;
  } else if (kind === "g" && circles.some((c) => c.key === id)) {
    const c = circles.find((c) => c.key === id);
    el.innerHTML = `<button type="button" class="link-btn spanel-x" data-close aria-label="Close">×</button>
      <p class="eyebrow">${id === "bin" ? "Removed" : "Group"}</p><h2 class="spanel-name">${esc(c.name)}</h2>
      <p class="muted">${count(c.items.length)}${S.editable ? " · drag the name to move the circle" : ""}</p>
      <div class="spanel-tools"><button type="button" class="btn-ghost" data-show>Zoom to it</button>
        ${S.editable && groupOf(id) ? `<button type="button" class="link-btn" data-rename>Rename</button><button type="button" class="link-btn danger" data-delete>Delete group</button>` : ""}</div>`;
  } else {
    S.picked = null;
    el.hidden = true;
    return;
  }
  el.hidden = false;
}

$("panel").addEventListener("click", async (ev) => {
  const kind = S.picked?.[0], id = S.picked?.slice(1);
  if (ev.target.closest("[data-close]")) return pick(null);
  if (ev.target.closest("[data-group-them]")) return newGroup(new Map(S.sel));
  const on = !!ev.target.closest("[data-trash]");
  if (on || ev.target.closest("[data-restore]")) await trash(S.sel.size ? [...S.sel.keys()] : [+id], on);
  else if (kind === "i") {
    const i = itemOf(+id);
    if (ev.target.closest("[data-digest]")) {
      try {
        const d = await localPost("/api/lib/link", { url: i.url, title: i.title });
        toast(d.dup ? "Already in the Digest" : `Sent to the Digest as #${d.n}`);
      } catch (e) {
        toast(failure(e));
      }
    }
  } else if (kind === "g") {
    const g = groupOf(id);
    if (ev.target.closest("[data-show]")) showCircle(id);
    else if (ev.target.closest("[data-rename]")) {
      const name = prompt("Rename group", g.name);
      if (name && name.trim()) edit("rename", { id: g.id, name });
    } else if (ev.target.closest("[data-delete]") && confirm(`Delete the group "${g.name}"? Its bubbles stay on the Shelf.`)) {
      edit("delete", { id: g.id }).then((ok) => ok && pick(null));
    }
  }
});

const called = (ids) => (ids.length > 1 ? count(ids.length) : nameOf(itemOf(ids[0])).slice(0, 80));
// Into the Bin (on), or back to where it was
async function trash(all, on) {
  const ids = all.filter((id) => !!itemOf(id).gone !== on), what = called(ids);
  if (!(await edit("trash", { ids, on }))) return;
  pick(null);
  toast(`${on ? "Removed" : "Put back"}: ${what}`, () => edit("trash", { ids, on: !on }));
}
async function clearBin() {
  const ids = S.items.filter((i) => i.gone).map((i) => i.id);
  if (confirm(`Delete ${count(ids.length)} in the Bin for good? There is no Undo.`) && (await edit("clear", { ids }))) toast(`Deleted ${count(ids.length)}.`);
}

function pick(key) {
  S.picked = key;
  S.sel.clear();
  mark();
}
function mark() {
  for (const el of world.querySelectorAll(".bubble, .circle-name")) {
    const on = el.dataset.id ? (S.sel.size ? S.sel.has(+el.dataset.id) : S.picked === `i${el.dataset.id}`) : S.picked === `g${el.dataset.group}`;
    if (on) el.setAttribute("aria-pressed", "true"); else el.removeAttribute("aria-pressed");
  }
  renderPanel();
}
// Shift+click: one more or one less. A bubble picked before joins the selection.
function toggle(el) {
  if (!S.sel.size && S.picked?.[0] === "i" && S.picked !== `i${el.dataset.id}`) S.sel.set(+S.picked.slice(1), world.querySelector(`.bubble[data-id="${S.picked.slice(1)}"]`).dataset.from);
  S.picked = null;
  if (!S.sel.delete(+el.dataset.id)) S.sel.set(+el.dataset.id, el.dataset.from);
  mark();
}

// --- View: pan and zoom ---
let view = JSON.parse(localStorage.getItem("shelfView") || "null"); // {x, y, k}: screen = world * k + (x, y)
let saveTimer;
function apply() {
  world.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.k})`;
  world.style.setProperty("--lk", Math.min(1, Math.max(0.5, view.k))); // names stay readable when zoomed out, without swamping
  document.querySelector(".zoom-level").textContent = `${Math.round(view.k * 100)}%`;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => localStorage.setItem("shelfView", JSON.stringify(view)), 300);
}
const toWorld = (cx, cy) => [(cx - view.x) / view.k, (cy - view.y) / view.k];
function zoomAt(cx, cy, factor) {
  const [wx, wy] = toWorld(cx, cy), k = Math.min(3, Math.max(0.08, view.k * factor));
  view = { x: cx - wx * k, y: cy - wy * k, k };
  apply();
}
function frame(x0, y0, x1, y1, maxK = 1.2) {
  const w = innerWidth, h = innerHeight, top = 90; // under the header
  const k = Math.min(maxK, Math.max(0.08, Math.min(w / (x1 - x0), (h - top) / (y1 - y0)) * 0.9));
  view = { k, x: w / 2 - ((x0 + x1) / 2) * k, y: top + (h - top) / 2 - ((y0 + y1) / 2) * k };
  apply();
}
function fit() {
  if (!circles.length) return;
  frame(Math.min(...circles.map((c) => c.x - c.r)), Math.min(...circles.map((c) => c.y - c.r - 60)),
    Math.max(...circles.map((c) => c.x + c.r)), Math.max(...circles.map((c) => c.y + c.r + (c.key === "bin" ? 60 : 0))));
}
function showCircle(key) {
  const c = circles.find((c) => c.key === key);
  if (c) frame(c.x - c.r, c.y - c.r - 60, c.x + c.r, c.y + c.r, 1.5);
}

space.addEventListener("wheel", (ev) => {
  ev.preventDefault();
  zoomAt(ev.clientX, ev.clientY, Math.exp(-ev.deltaY * (ev.ctrlKey ? 0.01 : 0.0015))); // ctrl: a trackpad pinch
}, { passive: false });
document.querySelector(".space-tools").addEventListener("click", (ev) => {
  const z = ev.target.closest("[data-zoom]")?.dataset.zoom;
  if (z === "fit") fit();
  else if (z) zoomAt(innerWidth / 2, innerHeight / 2, z === "in" ? 1.4 : 1 / 1.4);
  if (ev.target.closest("[data-new-group]")) newGroup();
  if (ev.target.closest("[data-select]")) boxing(!S.boxing);
});
function boxing(on) {
  S.boxing = on;
  document.querySelector("[data-select]").setAttribute("aria-pressed", on);
  space.classList.toggle("boxing", on);
}
async function newGroup(bubbles) {
  const name = prompt("Group name");
  const [x, y] = toWorld(innerWidth / 2, innerHeight / 2);
  if (!name || !name.trim()) return;
  const s = await edit("create", { name, x, y });
  if (!s) return;
  const g = s.groups.at(-1);
  if (bubbles) await move(bubbles, String(g.id));
  const c = circles.find((c) => c.key === String(g.id)), sx = c.x * view.k + view.x, sy = c.y * view.k + view.y;
  if (sx < 0 || sy < 90 || sx > innerWidth || sy > innerHeight) fit(); // pushed off screen by the circles already there
}

// While something is dragged the rest makes room; nothing is saved until it's dropped.
function makeRoom(g, wx, wy) { // bubbles: their rows close up, and the circle under the pointer opens a gap
  const over = circleAt(wx, wy), lead = seatOf(itemOf(+g.el.dataset.id));
  g.room = null;
  const grown = circles.map((c) => {
    const out = new Set([...g.bubbles].filter(([, from]) => from === c.key || c === over).map(([id]) => id));
    let now = out.size ? arrange(c, out) : c.seats;
    if (c === over) {
      const used = now.map((s) => s.row), row = Math.round((wy - c.y) / ROW);
      now = g.room = part(now, { ...lead, x: wx - c.x, row: used.length ? Math.max(Math.min(...used) - 1, Math.min(Math.max(...used) + 1, row)) : 0 });
    }
    const { section, bubbles } = shown(c);
    const home = (c.home ||= new Map(c.seats.map((s) => [s.i.id, s])));
    for (const s of now) if (home.has(s.i.id) && s.i.id !== lead.i.id) bubbles.get(s.i.id).style.translate = `${s.x - home.get(s.i.id).x}px 0px`;
    const r = Math.max(c.r, radius(now));
    Object.assign(section.querySelector(".ring").style, { width: `${2 * r}px`, height: `${2 * r}px` });
    section.querySelector(".circle-name").style.translate = `0px ${c.r - r}px`;
    if (c.key === "bin") section.querySelector(".clear-bin").style.translate = `0px ${r - c.r}px`;
    section.classList.toggle("drop", c === over && [...g.bubbles.values()].some((from) => from !== c.key));
    return { ...c, r, wide: Math.max(c.wide, r) };
  });
  step(push(grown, over?.key));
}
function step(now) {
  for (const [n, c] of circles.entries()) shown(c).section.style.translate = `${now[n].x - c.x}px ${now[n].y - c.y}px`;
}
function makeWay(g, dx, dy) { // a circle: the others step aside
  g.now = push(circles.map((c) => (c.key === g.key ? { ...c, x: c.x + dx, y: c.y + dy } : { ...c })));
  step(g.now.map((c, n) => (c.key === g.key ? { x: circles[n].x + dx, y: circles[n].y + dy } : c)));
}

// Pointers: one moves the view (or, on your PC, drags a circle by its name, bubbles into another circle, or a box
// around bubbles with Select or Shift); two pinch.
const pointers = new Map();
let gesture = null, moved = false;
space.addEventListener("pointerdown", (ev) => {
  if (ev.button > 0) return;
  pointers.set(ev.pointerId, [ev.clientX, ev.clientY]);
  moved = false;
  if (pointers.size === 2) {
    const [a, b] = [...pointers.values()];
    gesture = { type: "pinch", d: Math.hypot(a[0] - b[0], a[1] - b[1]), m: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2] };
    return;
  }
  const name = S.editable && ev.target.closest(".circle-name");
  const b = S.editable && ev.target.closest(".bubble");
  gesture = name ? { type: "circle", el: name.closest(".circle"), key: name.dataset.group }
    : b ? { type: "bubble", el: b, bubbles: S.sel.has(+b.dataset.id) ? new Map(S.sel) : new Map([[+b.dataset.id, b.dataset.from]]) }
    : S.editable && (S.boxing || ev.shiftKey) ? { type: "box" }
    : { type: "pan" };
  gesture.start = [ev.clientX, ev.clientY];
  gesture.last = [ev.clientX, ev.clientY];
});
space.addEventListener("pointermove", (ev) => {
  if (!pointers.has(ev.pointerId) || !gesture) return;
  pointers.set(ev.pointerId, [ev.clientX, ev.clientY]);
  if (gesture.type === "pinch") {
    const [a, b] = [...pointers.values()];
    const d = Math.hypot(a[0] - b[0], a[1] - b[1]), m = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    view.x += m[0] - gesture.m[0];
    view.y += m[1] - gesture.m[1];
    zoomAt(m[0], m[1], d / gesture.d);
    Object.assign(gesture, { d, m });
    moved = true;
    return;
  }
  const dx = ev.clientX - gesture.last[0], dy = ev.clientY - gesture.last[1];
  gesture.last = [ev.clientX, ev.clientY];
  if (!moved && Math.hypot(ev.clientX - gesture.start[0], ev.clientY - gesture.start[1]) < 6) return; // a click, so far
  if (!moved) {
    moved = true;
    space.setPointerCapture(ev.pointerId); // only once it's a drag: a click must still reach the bubble
    if (gesture.type === "bubble") { // the bubble leaves its circle and follows the pointer
      gesture.el.classList.add("dragging");
      world.append(gesture.el);
      if (gesture.bubbles.size > 1) gesture.el.insertAdjacentHTML("beforeend", `<span class="many">${gesture.bubbles.size}</span>`);
      for (const el of world.querySelectorAll(".circle .bubble")) el.classList.toggle("leaving", gesture.bubbles.get(+el.dataset.id) === el.dataset.from);
    } else if (gesture.type === "circle") {
      gesture.el.classList.add("held");
    } else if (gesture.type === "box") {
      gesture.el = document.createElement("div");
      gesture.el.className = "box";
      space.append(gesture.el);
    }
  }
  if (gesture.type === "pan") { view.x += dx; view.y += dy; apply(); }
  else if (gesture.type === "box") {
    const [x0, y0] = gesture.start;
    Object.assign(gesture.el.style, { left: `${Math.min(x0, ev.clientX)}px`, top: `${Math.min(y0, ev.clientY)}px`, width: `${Math.abs(ev.clientX - x0)}px`, height: `${Math.abs(ev.clientY - y0)}px` });
  }
  else if (gesture.type === "circle") makeWay(gesture, (ev.clientX - gesture.start[0]) / view.k, (ev.clientY - gesture.start[1]) / view.k);
  else if (gesture.type === "bubble") {
    const [wx, wy] = toWorld(ev.clientX, ev.clientY);
    Object.assign(gesture.el.style, { left: `${wx}px`, top: `${wy}px` });
    makeRoom(gesture, wx, wy);
  }
});
const circleAt = (wx, wy) => circles.find((c) => Math.hypot(wx - c.x, wy - c.y) < c.r);

function endGesture(ev) {
  if (!pointers.delete(ev.pointerId) || !gesture) return;
  const g = gesture;
  const rest = [...pointers.values()][0];
  gesture = rest ? { type: "pan", start: rest, last: rest } : null; // pinch down to one finger: keep panning
  if (!moved || g.type === "pinch" || g.type === "pan") return;
  if (g.type === "circle") edit("place", { places: Object.fromEntries(g.now.map((c) => [c.key, [c.x, c.y]])) });
  else if (g.type === "bubble") {
    const to = circleAt(...toWorld(ev.clientX, ev.clientY))?.key || "loose";
    for (const s of g.room || []) seats[to][s.i.id] = [s.x, s.row]; // it stays where it was dropped
    move(g.bubbles, to);
  }
  else if (g.type === "box") {
    const box = g.el.getBoundingClientRect();
    g.el.remove();
    if (!ev.shiftKey) S.sel.clear(); // Shift adds to what is selected
    for (const el of world.querySelectorAll(".bubble")) {
      const p = el.firstElementChild.getBoundingClientRect(), x = p.x + p.width / 2, y = p.y + p.height / 2;
      if (x > box.left && x < box.right && y > box.top && y < box.bottom) S.sel.set(+el.dataset.id, el.dataset.from);
    }
    S.picked = null;
    mark();
    if (S.sel.size) boxing(false); // next: drag them
  }
}
space.addEventListener("pointerup", endGesture);
space.addEventListener("pointercancel", (ev) => { moved = false; gesture?.type === "box" && gesture.el?.remove(); endGesture(ev); render(); });

// Clicks pick: a bubble or a circle's name shows in the panel; empty space clears it. A drag isn't a click.
space.addEventListener("click", (ev) => {
  if (moved) return;
  if (ev.target.closest("[data-clear-bin]")) return clearBin();
  const b = ev.target.closest(".bubble"), name = ev.target.closest(".circle-name");
  if (b && S.editable && (ev.shiftKey || S.boxing)) return toggle(b);
  pick(b ? `i${b.dataset.id}` : name ? `g${name.dataset.group}` : null);
});
space.addEventListener("dblclick", (ev) => {
  const b = ev.target.closest(".bubble");
  if (b && itemOf(+b.dataset.id).url) window.open(safeUrl(itemOf(+b.dataset.id).url), "_blank", "noopener");
});

// Bubbles (id -> circle each came from) dropped into a circle, or on empty space: out of their groups. From the Bin,
// a bubble goes only where it was dropped, not back to its old groups as well.
async function move(bubbles, to) {
  const groups = {}, before = {}, binned = [...bubbles.keys()].filter((id) => itemOf(id).gone);
  if (to === "bin") return binned.length === bubbles.size ? render() : trash([...bubbles.keys()], true);
  for (const g of S.groups) {
    const key = String(g.id);
    const now = new Set(g.items);
    for (const [id, from] of bubbles) {
      if (key === to) now.add(id);
      else if (key === from || from === "bin") now.delete(id);
    }
    if (now.size !== g.items.length) { groups[key] = [...now]; before[key] = g.items; }
  }
  const regroup = Object.keys(groups).length;
  if (!regroup && !binned.length) return render(); // back where they were
  if (regroup && !(await edit("regroup", { groups }))) return;
  if (binned.length && !(await edit("trash", { ids: binned, on: false }))) return;
  pick(null);
  const what = called([...bubbles.keys()]);
  toast(to !== "loose" ? `Moved to ${groupOf(to).name}: ${what}` : binned.length ? `Put back: ${what}` : `Taken out of the group: ${what}`, async () => {
    if (binned.length) await edit("trash", { ids: binned, on: true });
    if (regroup) await edit("regroup", { groups: before });
  });
}

// --- Adding: the box, a paste or a drop anywhere on the page ---
async function addText(text) {
  if (!text.trim()) return;
  if (S.editable) return added(await edit("paste", { text }));
  // From another device: issues, which hold 65,536 characters each
  const parts = [""];
  for (const line of text.split("\n")) {
    if (parts.at(-1).length + line.length > 60000) parts.push("");
    parts[parts.length - 1] += `${line}\n`;
  }
  try {
    for (const part of parts) toast((await shelfIssue(part.trim().split("\n")[0], part.trim())).text);
    setTimeout(load, 5000); // they show as waiting
    return true;
  } catch (e) {
    toast(`Not added: ${failure(e)}`);
  }
}
async function addPictures(files) {
  if (!S.editable) return toast("Pictures can only be added on your PC.");
  for (const f of files) {
    const url = await new Promise((done) => { const r = new FileReader(); r.onload = () => done(r.result); r.readAsDataURL(f); });
    const named = /^image\.\w+$/.test(f.name) ? "" : f.name.replace(/\.\w+$/, ""); // a copied picture is always image.png
    if (!added(await edit("image", { data: url.split(",")[1], name: named }))) return;
  }
}
function added(s) {
  if (!s) return false;
  const { added: ids, dup, bad } = s.result;
  if (ids.length > 1) fit(); // a pile: show all of it
  toast([ids.length && `Added ${ids.length}.`, dup.length && `${dup.length} already on the Shelf.`, bad && `${bad} couldn't be read as links.`].filter(Boolean).join(" "),
    ids.length ? () => edit("trash", { ids, on: true }) : null);
  return true;
}
$("add-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const btn = ev.target.querySelector("button");
  btn.disabled = true;
  if (await addText($("add-url").value)) $("add-url").value = "";
  btn.disabled = false;
});
$("add-url").addEventListener("keydown", (ev) => {
  if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing) { ev.preventDefault(); $("add-form").requestSubmit(); }
});
// Tabs sent by email or kept in Notes show as titles; the links behind them are only in the copy's HTML. When links make
// up most of what was copied, it becomes one [title](link) per line. A quote with a few links in it stays a quote.
function textIn(data) {
  const text = data.getData("text/plain"), html = data.getData("text/html");
  if (!html) return text;
  const body = new DOMParser().parseFromString(html, "text/html").body;
  for (const el of body.querySelectorAll("style, script")) el.remove();
  const size = (s) => s.replace(/\s/g, "").length;
  const links = [...body.querySelectorAll("a")].filter((a) => /^https?:/i.test(a.href) && a.textContent.trim());
  if (!links.length || links.reduce((n, a) => n + size(a.textContent), 0) < size(body.textContent) / 2) return text;
  for (const el of body.querySelectorAll("br, p, div, li, tr, h1, h2, h3")) el.after("\n");
  for (const a of links) {
    const title = a.textContent.replace(/\s+/g, " ").trim();
    a.replaceWith(/https?:\/\//.test(title) ? `\n${a.href}\n` : `\n[${title}](${a.href})\n`);
  }
  return body.textContent.split("\n").map((l) => l.trim()).filter(Boolean).join("\n");
}
const picturesIn = (data) => [...data.files].filter((f) => f.type.startsWith("image/"));
addEventListener("paste", (ev) => {
  const files = picturesIn(ev.clipboardData), plain = ev.clipboardData.getData("text/plain");
  if (files.length && !plain) { ev.preventDefault(); return addPictures(files); }
  const text = textIn(ev.clipboardData), box = $("add-url");
  if (ev.target === box && text !== plain) {
    ev.preventDefault();
    box.setRangeText(text, box.selectionStart, box.selectionEnd, "end");
  } else if (!ev.target.closest?.("input, textarea, dialog") && S.editable) addText(text);
});
addEventListener("dragover", (ev) => ev.preventDefault());
addEventListener("drop", (ev) => {
  ev.preventDefault();
  const files = picturesIn(ev.dataTransfer);
  if (files.length) addPictures(files);
  else addText(ev.dataTransfer.getData("text/uri-list") || textIn(ev.dataTransfer));
});

addEventListener("keydown", (ev) => {
  if (ev.target.closest?.("input, textarea, select, dialog") || ev.ctrlKey || ev.metaKey || ev.altKey) return;
  if (ev.key === "Escape") { boxing(false); pick(null); }
  else if (ev.key === "+" || ev.key === "=") zoomAt(innerWidth / 2, innerHeight / 2, 1.4);
  else if (ev.key === "-") zoomAt(innerWidth / 2, innerHeight / 2, 1 / 1.4);
  else if (ev.key === "0") fit();
});
addEventListener("focus", () => gesture || load());
addEventListener("token", load);
if (view) apply();
Promise.all([FONT, NAME].map((f) => document.fonts.load(f))).catch(() => {}).then(load); // widths are measured with it
