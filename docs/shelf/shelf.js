// Shelf page: a space to pan and zoom. Each group is a circle of bubbles (thumbnail + title); one more circle
// holds what is in no group. Reads ../data/shelf.json, or the worker on your PC, where it can also add,
// move and remove. Only group positions are saved; bubbles are laid out inside their circle.
const S = { items: [], groups: [], places: {}, adding: [], waiting: [], digested: new Map(), editable: false, picked: null };
const BUBBLE = 150; // world px between bubble centres
const space = $("space"), world = $("world");
const itemOf = (id) => S.items.find((i) => i.id === id);
const groupOf = (id) => S.groups.find((g) => String(g.id) === String(id));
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
  const [site, rows, issues] = await Promise.all([
    s ? s : fetch("../data/shelf.json", { cache: "no-cache" }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
    fetch("../data/index.json", { cache: "no-cache" }).then((r) => (r.ok ? r.json() : [])).catch(() => []),
    fetch(`https://api.github.com/repos/${REPO}/issues?state=open&labels=shelf&creator=${OWNER}&per_page=100`)
      .then((r) => (r.ok ? r.json() : [])).catch(() => []),
  ]);
  S.editable = !!s;
  if (seen === version) setShelf(site || {});
  S.digested = new Map(rows.map((r) => [r.key, r.n]));
  S.waiting = issues.map((i) => ({ n: i.number, url: findUrl(i.title) || findUrl(i.body), title: findUrl(i.title) ? "" : i.title }));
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
  S.adding = s.adding || [];
  clearTimeout(S.timer);
  if (S.adding.length) S.timer = setTimeout(refresh, 2000); // looked up on the PC; the bubble shows when it's done
}

let refreshing = false;
async function refresh() {
  if (refreshing || !S.editable) return;
  refreshing = true;
  try { setShelf(await (await fetch(`${LOCAL}/api/shelf`)).json()); render(); } catch {}
  refreshing = false;
}

// An edit through the worker; the reply is the whole new shelf.
async function edit(action, body) {
  try {
    setShelf(await localPost(`/api/shelf/${action}`, body));
    render();
    return true;
  } catch (e) {
    toast(failure(e));
    return false;
  }
}

// --- Layout: circles and the bubbles in them, in world px ---
// Bubbles on a hex grid, nearest the centre first, so a circle stays round at any size.
function spiral(n) {
  const spots = [];
  for (let k = 1; spots.length < n; k++) { // grow the grid until it holds n
    spots.length = 0;
    for (let q = -k; q <= k; q++) for (let r = Math.max(-k, -q - k); r <= Math.min(k, -q + k); r++) spots.push([BUBBLE * (q + r / 2), BUBBLE * (Math.sqrt(3) / 2) * r]);
  }
  return spots.sort((a, b) => Math.hypot(...a) - Math.hypot(...b) || Math.atan2(a[1], a[0]) - Math.atan2(b[1], b[0])).slice(0, n);
}

function layout() {
  const inGroup = new Set(S.groups.flatMap((g) => g.items));
  const circles = [{ key: "loose", name: "Not in a group", items: S.items.filter((i) => !i.gone && !inGroup.has(i.id)) },
    ...S.groups.map((g) => ({ key: String(g.id), name: g.name, items: live(g.items) }))];
  let x = null, y = 0;
  for (const c of circles) {
    c.items.sort((a, b) => b.added.localeCompare(a.added)); // newest in the middle
    c.spots = spiral(c.items.length);
    c.r = Math.max(0, ...c.spots.map(([sx, sy]) => Math.hypot(sx, sy))) + 110; // just round the bubbles it has
    const saved = S.places[c.key];
    if (saved) [c.x, c.y] = saved;
    else { // not placed yet: in a row to the right of the one before
      c.x = x === null ? 0 : x + c.r;
      c.y = y;
    }
    x = c.x + c.r + 80;
    y = c.y;
  }
  return circles;
}

const thumbSrc = (i) => (S.editable ? `${LOCAL}/digest/data/shelf/${i.thumb}` : `../data/shelf/${i.thumb}`); // new ones aren't on the site for a minute

let circles = [];
function render() {
  circles = layout();
  world.innerHTML = circles.map((c) => `<section class="circle${c.key === "loose" ? " loose" : ""}" data-key="${c.key}" style="left:${c.x}px;top:${c.y}px">
    <div class="ring" style="width:${2 * c.r}px;height:${2 * c.r}px"></div>
    <button type="button" class="circle-name" data-group="${c.key}" style="top:${-c.r}px"${S.picked === `g${c.key}` ? ' aria-pressed="true"' : ""}>${esc(c.name)} <span>${c.items.length}</span></button>
    ${c.items.map((i, n) => bubble(i, c, c.spots[n])).join("")}
    ${c.items.length ? "" : `<p class="circle-empty">${c.key === "loose" ? (S.items.length ? "Everything is in a group." : "Nothing here yet. Add a link above, or send videos here from Sort.") : S.editable ? "Drag bubbles here." : "Empty."}</p>`}
  </section>`).join("");
  $("notes").innerHTML = [
    S.adding.length && `Adding: ${S.adding.map((u) => esc(u.replace(/^https?:\/\/(www\.)?/, "").slice(0, 50))).join(", ")}…`,
    S.waiting.length && `${S.waiting.length} waiting for your PC: ${S.waiting.map((w) => esc(w.title || (w.url || "").replace(/^https?:\/\/(www\.)?/, "").slice(0, 50))).join(", ")}`,
  ].filter(Boolean).join("<br>");
  $("where").textContent = S.editable ? "Editing on this PC" : "";
  document.querySelector("[data-new-group]").hidden = !S.editable;
  renderPanel();
}

function bubble(i, c, [x, y]) {
  const picked = S.picked === `i${i.id}` ? ' aria-pressed="true"' : "";
  return `<button type="button" class="bubble" data-id="${i.id}" data-from="${c.key}" style="left:${x}px;top:${y}px"${picked} title="${esc(i.title)}">
    <span class="bubble-pic">${i.thumb ? `<img src="${esc(thumbSrc(i))}" alt="" draggable="false" onerror="this.remove()">` : `<span class="src">${esc(i.source)}</span>`}</span>
    <span class="bubble-title">${esc(i.title)}</span></button>`;
}

// --- The panel: what you picked ---
function renderPanel() {
  const el = $("panel");
  const kind = S.picked?.[0], id = S.picked?.slice(1);
  if (kind === "i" && itemOf(+id) && !itemOf(+id).gone) {
    const i = itemOf(+id), n = S.digested.get(i.key);
    const groups = S.groups.filter((g) => g.items.includes(i.id));
    const meta = [label(i.source), i.duration ? mmss(i.duration) : "", i.author].filter(Boolean).map(esc).join(" · ");
    el.innerHTML = `<button type="button" class="link-btn spanel-x" data-close aria-label="Close">×</button>
      <a class="spanel-pic" href="${esc(safeUrl(i.url))}" target="_blank" rel="noopener">${i.thumb ? `<img src="${esc(thumbSrc(i))}" alt="">` : ""}</a>
      <a class="spanel-title" href="${esc(safeUrl(i.url))}" target="_blank" rel="noopener">${esc(i.title)}</a>
      <p class="muted spanel-meta">${meta}</p>
      ${groups.length ? `<p class="spanel-groups">${groups.map((g) => `<span class="chip">${esc(g.name)}</span>`).join("")}</p>` : ""}
      <div class="spanel-tools">
        <a class="btn" href="${esc(safeUrl(i.url))}" target="_blank" rel="noopener">Open ${ICON.out}</a>
        ${n ? `<a class="btn-ghost" href="../#/e/${n}">Digested</a>` : S.editable ? `<button type="button" class="btn-ghost" data-digest>Digest it</button>` : ""}
        ${S.editable ? `<button type="button" class="link-btn danger" data-trash>Remove</button>` : ""}
      </div>`;
  } else if (kind === "g" && (id === "loose" || groupOf(id))) {
    const c = circles.find((c) => c.key === id);
    el.innerHTML = `<button type="button" class="link-btn spanel-x" data-close aria-label="Close">×</button>
      <p class="eyebrow">Group</p><h2 class="spanel-name">${esc(c.name)}</h2>
      <p class="muted">${c.items.length} ${c.items.length === 1 ? "bubble" : "bubbles"}${S.editable ? " · drag the name to move the circle" : ""}</p>
      <div class="spanel-tools"><button type="button" class="btn-ghost" data-show>Zoom to it</button>
        ${S.editable && id !== "loose" ? `<button type="button" class="link-btn" data-rename>Rename</button><button type="button" class="link-btn danger" data-delete>Delete group</button>` : ""}</div>`;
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
  if (kind === "i") {
    const i = itemOf(+id);
    if (ev.target.closest("[data-trash]")) {
      if (await edit("trash", { ids: [i.id], on: true })) toast(`Removed: ${i.title}`, () => edit("trash", { ids: [i.id], on: false }));
    } else if (ev.target.closest("[data-digest]")) {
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

function pick(key) {
  S.picked = key;
  for (const el of world.querySelectorAll("[aria-pressed]")) el.removeAttribute("aria-pressed");
  if (key) world.querySelector(key[0] === "i" ? `.bubble[data-id="${key.slice(1)}"]` : `.circle-name[data-group="${key.slice(1)}"]`)?.setAttribute("aria-pressed", "true");
  renderPanel();
}

// --- View: pan and zoom ---
let view = JSON.parse(localStorage.getItem("shelfView") || "null"); // {x, y, k}: screen = world * k + (x, y)
let saveTimer;
function apply() {
  world.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.k})`;
  world.style.setProperty("--lk", Math.min(1, Math.max(0.5, view.k))); // names stay readable when zoomed out, without swamping
  space.classList.toggle("far", view.k < 0.45);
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
    Math.max(...circles.map((c) => c.x + c.r)), Math.max(...circles.map((c) => c.y + c.r)));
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
  if (ev.target.closest("[data-new-group]")) {
    const name = prompt("Group name");
    const [x, y] = toWorld(innerWidth / 2, innerHeight / 2);
    if (name && name.trim()) edit("create", { name, x, y });
  }
});

// Pointers: one moves the view (or, on your PC, drags a circle by its name or a bubble into another circle); two pinch.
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
    : b ? { type: "bubble", el: b, id: +b.dataset.id, from: b.dataset.from }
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
    }
  }
  if (gesture.type === "pan") { view.x += dx; view.y += dy; apply(); }
  else if (gesture.type === "circle") {
    gesture.el.style.left = `${parseFloat(gesture.el.style.left) + dx / view.k}px`;
    gesture.el.style.top = `${parseFloat(gesture.el.style.top) + dy / view.k}px`;
  } else if (gesture.type === "bubble") {
    const [wx, wy] = toWorld(ev.clientX, ev.clientY);
    Object.assign(gesture.el.style, { left: `${wx}px`, top: `${wy}px` });
    const over = circleAt(wx, wy)?.key;
    for (const c of world.querySelectorAll(".circle")) c.classList.toggle("drop", c.dataset.key === over && over !== gesture.from);
  }
});
const circleAt = (wx, wy) => circles.find((c) => Math.hypot(wx - c.x, wy - c.y) < c.r);

function endGesture(ev) {
  if (!pointers.delete(ev.pointerId) || !gesture) return;
  const g = gesture;
  const rest = [...pointers.values()][0];
  gesture = rest ? { type: "pan", start: rest, last: rest } : null; // pinch down to one finger: keep panning
  if (!moved || g.type === "pinch" || g.type === "pan") return;
  if (g.type === "circle") edit("place", { id: g.key === "loose" ? "loose" : +g.key, x: parseFloat(g.el.style.left), y: parseFloat(g.el.style.top) });
  else if (g.type === "bubble") drop(g.id, g.from, circleAt(...toWorld(ev.clientX, ev.clientY))?.key || "loose");
}
space.addEventListener("pointerup", endGesture);
space.addEventListener("pointercancel", (ev) => { moved = false; endGesture(ev); render(); });

// Clicks pick: a bubble or a circle's name shows in the panel; empty space clears it. A drag isn't a click.
space.addEventListener("click", (ev) => {
  if (moved) return;
  const b = ev.target.closest(".bubble"), name = ev.target.closest(".circle-name");
  pick(b ? `i${b.dataset.id}` : name ? `g${name.dataset.group}` : null);
});
space.addEventListener("dblclick", (ev) => {
  const b = ev.target.closest(".bubble");
  if (b) window.open(safeUrl(itemOf(+b.dataset.id).url), "_blank", "noopener");
});

// A bubble dropped: into another circle (out of the group it came from), or out of its group onto empty space.
async function drop(id, from, to) {
  const src = groupOf(from), dst = groupOf(to), i = itemOf(id);
  if (to === from || (to === "loose" && !src)) return render(); // back where it was
  if (dst?.items.includes(id)) { // already there too: just leave the source group
    if (src) await edit("remove", { id: src.id, items: [id] });
    return render();
  }
  if (dst && !(await edit("add", { id: dst.id, items: [id] }))) return render();
  if (src && !(await edit("remove", { id: src.id, items: [id] }))) return;
  const undo = () => (dst ? edit("remove", { id: dst.id, items: [id] }) : Promise.resolve()).then(() => src && edit("add", { id: src.id, items: [id] }));
  toast(dst ? `${src ? "Moved" : "Added"} to ${dst.name}: ${i.title}` : `Taken out of ${src.name}`, undo);
}

// --- Adding ---
$("add-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const url = findUrl($("add-url").value);
  if (!url) return toast("That isn't a link.");
  const btn = ev.target.querySelector("button");
  btn.disabled = true;
  try {
    const r = await shelfAdd({ url }, S.editable);
    $("add-url").value = "";
    toast(r.text);
    if (r.state) { setShelf(r.state); render(); } else setTimeout(load, 5000); // the issue shows as waiting
  } catch (e) {
    toast(`Not added: ${failure(e)}`);
  } finally {
    btn.disabled = false;
  }
});

addEventListener("keydown", (ev) => {
  if (ev.target.closest?.("input, textarea, select, dialog") || ev.ctrlKey || ev.metaKey || ev.altKey) return;
  if (ev.key === "Escape") pick(null);
  else if (ev.key === "+" || ev.key === "=") zoomAt(innerWidth / 2, innerHeight / 2, 1.4);
  else if (ev.key === "-") zoomAt(innerWidth / 2, innerHeight / 2, 1 / 1.4);
  else if (ev.key === "0") fit();
});
addEventListener("focus", load);
if (view) apply();
load();
