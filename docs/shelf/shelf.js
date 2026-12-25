// Shelf page: a space to pan and zoom. Each group is a circle of bubbles (thumbnail + title); one more circle
// holds what is in no group. The data is private: it comes from the worker on your PC, where you can also add, move
// and remove, or from the shelf-data repo with this device's token. Circle positions are saved with the data; each
// bubble's place inside its circle is kept in this browser.
const S = { items: [], groups: [], places: {}, waiting: [], digested: new Map(), editable: false, locked: "", picked: null,
  sel: new Map(), boxing: false, // sel: several bubbles, item id -> the circle it was picked in
  draft: new Map(JSON.parse(localStorage.getItem("shelfDraft") || "[]")), // item id -> the circle Auto-sort put it in, not saved yet
  fresh: JSON.parse(localStorage.getItem("shelfFresh") || "[]"), sorting: false }; // new groups it suggests: {id: "new1", name, items: [], at}
const space = $("space"), world = $("world");
const itemOf = (id) => S.items.find((i) => i.id === id);
const allGroups = () => (S.editable ? [...S.groups, ...S.fresh] : S.groups);
const groupOf = (id) => allGroups().find((g) => String(g.id) === String(id));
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
  if (S.editable) for (const [id, key] of S.draft) { // removed, or sorted elsewhere, meanwhile
    if (!itemOf(id) || itemOf(id).gone || !groupOf(key) || S.groups.some((g) => g.items.includes(id))) S.draft.delete(id);
  }
  for (const id of S.sel.keys()) if (!itemOf(id) || itemOf(id).gone) S.sel.delete(id);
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
const FONT = '700 22px Lato, "Noto Sans SC", sans-serif'; // as .words in shelf.css, before its size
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

// Bubbles are soft bodies: each circle pulls its own to the middle, and they push each other off. A body is a box
// (hx, hy: half its size) with a round edge (rr) about it, so words are a pill and a picture is a rounded square; x, y
// from the circle's middle. ox, oy: how far it still has to fly in from where it was.
const GAP = 10, REACH = 2 * (30 + 38 + GAP / 2); // further apart than this from top to bottom, two never touch
function sizeOf(i) { // w: width; px: size of the words. Few words are big and round, a long title is small
  if (i.thumb) return { i, w: 170, px: 22, hx: 47, hy: 30, rr: 38 + GAP / 2 };
  const wide = measured(FONT, wordsOf(i).replace(/\s+/g, " ")), px = Math.round(Math.max(20, Math.min(38, 22 * Math.sqrt(130 / wide))));
  const half = Math.round(px * 0.65) + 9, w = Math.max(2 * half, Math.min(320, Math.ceil((wide * px) / 22 + 1.6 * px) + 8)); // as the padding in shelf.css
  return { i, w, px, hx: w / 2 - half, hy: 0, rr: half + GAP / 2 };
}
const spots = JSON.parse(localStorage.getItem("shelfSpots") || "{}"); // circle -> {item id: [x, y]}, as last seen here
const rooms = new Map(); // circle key -> what is on screen of it: bodies, x, y, r; kept between redraws

function bump(bodies, still) { // one round of pushing; returns the deepest overlap it found
  let worst = 0;
  bodies.sort((a, b) => a.y - b.y);
  for (let n = 0; n < bodies.length; n++) for (let m = n + 1; m < bodies.length; m++) {
    const a = bodies[n], b = bodies[m], dx = b.x - a.x, dy = b.y - a.y;
    if (dy > REACH) break;
    const fx = Math.abs(dx) - a.hx - b.hx, fy = Math.abs(dy) - a.hy - b.hy; // between the boxes; the round edges come on top
    const sx = dx < 0 ? -1 : 1, sy = dy < 0 || (!dy && a.i.id > b.i.id) ? -1 : 1, far = Math.hypot(Math.max(fx, 0), Math.max(fy, 0));
    const [ux, uy, d] = far ? [(sx * Math.max(fx, 0)) / far, (sy * Math.max(fy, 0)) / far, far] : fx > fy ? [sx, 0, fx] : [(0.7 * dx) / (a.hx + b.hx), sy, fy]; // one above the other: also a little sideways, so no towers
    const deep = a.rr + b.rr - d;
    if (deep <= 0) continue;
    worst = Math.max(worst, deep);
    const share = a === still ? 0 : b === still ? 1 : 0.5;
    a.x -= ux * deep * share; a.y -= uy * deep * share;
    b.x += ux * deep * (1 - share); b.y += uy * deep * (1 - share);
  }
  return worst;
}
const cap = (v) => Math.max(-30, Math.min(30, v));
function step(c) { // one frame of a circle; false once it has come to rest
  const all = [...c.bodies.values(), ...(c.guest ? [c.guest] : [])];
  let flying = false, sx = 1, sy = 1, area = 0; // pull harder along the longer side, or wide pills stack into a tower
  for (const b of all) { sx += b.x * b.x; sy += b.y * b.y; area += 4 * (b.hx + b.rr) * (b.hy + b.rr); }
  const pull = (v) => 0.04 * c.heat * (v < 1 ? 2 * v - 1 : v); // below a half it pushes out instead
  const room = Math.sqrt(area / 0.8 / Math.PI); // the circle they would fill if packed well
  const lean = Math.max(0.3, Math.min(3, (sx / sy) ** 1.5));
  for (const b of all) {
    if (b === c.guest) continue;
    const vx = cap(b.x - b.px) * 0.7, vy = cap(b.y - b.py) * 0.7;
    b.px = b.x; b.py = b.y;
    b.x += vx - b.x * pull(lean);
    b.y += vy - b.y * pull(1 / lean);
    const out = Math.max(0, Math.hypot(b.x, b.y) - room) * 0.15 * c.heat; // sticking out: slide round to where there's room
    if (Math.abs(b.y) > Math.abs(b.x)) { b.x += b.x < 0 ? -out : out; b.y -= Math.sign(b.y) * out; }
    else { b.y += b.y < 0 ? -out : out; b.x -= Math.sign(b.x) * out; }
    b.ox *= 0.84; b.oy *= 0.84;
    if (Math.hypot(b.ox, b.oy) > 0.5) flying = true; else b.ox = b.oy = 0;
  }
  let worst = 0;
  for (let n = 0; n < 4; n++) worst = bump(all, c.guest);
  c.heat *= 0.97;
  if (flying || c.heat > 0.01 || (worst > 0.5 && ++c.late < 300)) return true; // late: too tight to ever come apart
  c.late = 0;
  return false;
}
function warm(c, heat) { c.heat = Math.max(c.heat, heat); c.awake = true; c.late = 0; }
const radius = (c) => Math.max(110, ...[...c.bodies.values(), ...(c.guest ? [c.guest] : [])].map((b) => Math.hypot(Math.abs(b.x) + b.hx, Math.abs(b.y) + b.hy) + b.rr + 26));

// Circles that overlap push each other apart, the smaller one more. The names above need room too.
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

// The circles and their bodies as the data has them now. `from`: item id -> where it shows, in world px, to fly in from.
function layout(from) {
  const draft = S.editable ? [...S.draft] : [];
  const inGroup = new Set([...S.groups.flatMap((g) => g.items), ...draft.map(([id]) => id)]);
  const all = [{ key: "loose", name: "Unsorted", items: S.items.filter((i) => !i.gone && !inGroup.has(i.id)) },
    ...allGroups().map((g) => ({ key: String(g.id), name: g.name, items: live([...g.items, ...draft.filter(([, key]) => key === String(g.id)).map(([id]) => id)]) }))];
  for (const { key, name } of all) { // a suggested group that was just saved: the same circle under its new id
    const [was, c] = rooms.has(key) ? [] : [...rooms].find(([k, c]) => k.startsWith("new") && c.name === name && !all.some((o) => o.key === k)) || [];
    if (c) { rooms.delete(was); rooms.set(key, c); }
  }
  for (const key of rooms.keys()) if (!all.some((c) => c.key === key)) rooms.delete(key);
  let before = null;
  return all.map((now) => {
    const c = rooms.get(now.key) || { bodies: new Map(), heat: 0, late: 0 }, isNew = !rooms.has(now.key);
    rooms.set(now.key, Object.assign(c, now, { guest: null, held: null, into: null }));
    c.items.sort((a, b) => b.added.localeCompare(a.added)); // newest in the middle, at first
    const ids = new Set(c.items.map((i) => i.id));
    for (const id of c.bodies.keys()) if (!ids.has(id)) { c.bodies.delete(id); warm(c, 0.4); }
    let area = 0;
    for (const b of c.bodies.values()) area += 4 * (b.hx + b.rr) * (b.hy + b.rr);
    for (const [n, i] of c.items.entries()) {
      const size = sizeOf(i), old = c.bodies.get(i.id), spot = spots[c.key]?.[i.id], at = !isNew && from.get(i.id);
      if (old) {
        if (old.w !== size.w || old.hy !== size.hy) warm(c, 0.3);
        Object.assign(old, size);
        continue;
      }
      let x, y, ox = 0, oy = 0;
      if (at) {
        [x, y] = [at[0] - c.x, at[1] - c.y];
        const k = Math.min(1, (c.r - 40) / (Math.hypot(x, y) || 1)); // from outside, it comes in at the edge
        [ox, oy, x, y] = [x - x * k, y - y * k, x * k, y * k];
        warm(c, 0.5);
      } else if (spot) {
        [x, y] = spot;
        warm(c, 0);
      } else { // nowhere yet: a spiral outwards, like seeds in a sunflower
        area += 4 * (size.hx + size.rr) * (size.hy + size.rr);
        const r = Math.sqrt(area / Math.PI);
        [x, y] = [1.2 * r * Math.cos(n * 2.4), (r / 1.2) * Math.sin(n * 2.4)];
        warm(c, 1);
      }
      c.bodies.set(i.id, { ...size, x, y, px: x, py: y, ox, oy });
    }
    if (isNew) { for (let n = 0; n < 400 && c.awake; n++) c.awake = step(c); }
    const r = radius(c), saved = S.places[c.key] || groupOf(c.key)?.at;
    [c.bx, c.by] = saved || (before ? [before.bx + before.wide + r + 80, before.by] : [0, 0]); // not placed yet: right of the one before
    c.wide = r;
    before = c;
    return c;
  });
}
// Where the circles are heading: their saved places, pushed apart as they grow
function aim(over) {
  for (const c of circles) {
    c.goal = radius(c);
    c.wide = Math.max(c.goal, measured(NAME, `${c.name} ${c.items.length}`) / 2 + 20); // a small circle can be narrower than its name
  }
  const free = circles.filter((c) => !c.into), to = spread(free, over?.key); // one held over a group to merge pushes nothing: that group stays under it
  for (const [n, c] of free.entries()) [c.tx, c.ty] = [to[n].x, to[n].y];
}
const spread = (list, still) => push(list.map((c) => ({ key: c.key, x: c.held?.[0] ?? c.bx, y: c.held?.[1] ?? c.by, r: c.goal, wide: c.wide })), still);

// --- Motion: runs only until everything has come to rest ---
const still = matchMedia("(prefers-reduced-motion: reduce)");
let ticking = 0, lastTick = 0;
function wake() {
  if (still.matches) { for (let n = 0; n < 200 && advance(); n++); paint(); rested(); }
  else ticking ||= requestAnimationFrame(tick);
}
function tick(now) {
  ticking = 0;
  const due = now - lastTick > 13; // the same speed on a 144 Hz screen
  const busy = due ? advance() : true;
  if (due) { lastTick = now; paint(); }
  if (busy) wake(); else rested();
}
function advance() {
  let busy = false;
  for (const c of circles) if (c.awake) { c.moved = true; c.awake = step(c); busy ||= c.awake; }
  aim(gesture?.over);
  for (const c of circles) {
    const to = c.held ? { x: c.held[0], y: c.held[1], r: c.goal } : { x: c.tx, y: c.ty, r: c.goal };
    for (const k of ["x", "y", "r"]) {
      const d = to[k] - c[k];
      if (c.held && k !== "r" || still.matches || Math.abs(d) < 0.3) c[k] = to[k];
      else { c[k] += d * 0.2; busy = true; }
    }
  }
  return busy;
}
function paint(all) {
  for (const c of circles) {
    c.section.style.translate = `${c.x}px ${c.y}px`;
    c.ring.style.width = c.ring.style.height = `${2 * c.r}px`;
    c.title.style.translate = `0px ${-c.r}px`;
    if (all || c.moved) for (const [id, b] of c.bodies) c.els.get(id).style.translate = `${b.x + b.ox}px ${b.y + b.oy}px`;
    c.moved = false;
  }
}
function rested() {
  if (!S.items.length) return; // not loaded, or locked: keep what is remembered
  for (const key of Object.keys(spots)) delete spots[key];
  for (const c of circles) spots[c.key] = Object.fromEntries([...c.bodies].map(([id, b]) => [id, [Math.round(b.x), Math.round(b.y)]]));
  localStorage.setItem("shelfSpots", JSON.stringify(spots));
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
const dropped = new Map(); // item id -> where it was let go, in world px
function render() {
  const from = new Map();
  for (const c of circles) for (const [id, b] of c.bodies) from.set(id, [c.x + b.x + b.ox, c.y + b.y + b.oy]);
  for (const [id, at] of dropped) from.set(id, at);
  dropped.clear();
  S.fresh = S.fresh.filter((g) => [...S.draft.values()].includes(g.id)); // nothing left in it
  circles = layout(from);
  aim();
  for (const g of S.fresh) g.at ??= [rooms.get(g.id).tx, rooms.get(g.id).ty];
  for (const c of circles) if (c.x === undefined) {
    [c.x, c.y, c.r] = [c.tx, c.ty, c.goal];
    for (const [id, b] of c.bodies) if (from.has(id)) { [b.ox, b.oy] = [from.get(id)[0] - c.x - b.x, from.get(id)[1] - c.y - b.y]; warm(c, 0); } // from where they were
  }
  world.innerHTML = circles.map((c) => `<section class="circle ${c.key === "loose" ? "loose" : c.key.startsWith("new") ? "fresh" : ""}" data-key="${c.key}">
    <div class="ring"></div>
    <button type="button" class="circle-name" data-group="${c.key}"${S.picked === `g${c.key}` ? ' aria-pressed="true"' : ""}${S.editable && c.key !== "loose" ? ' title="Double-click to rename"' : ""}>${esc(c.name)} <span>${c.items.length}</span></button>
    ${c.items.map((i) => bubble(i, c)).join("")}
    ${c.items.length ? "" : `<p class="circle-empty">${c.key === "loose" ? empty() : S.editable ? "Drag bubbles here." : "Empty."}</p>`}
  </section>`).join("");
  for (const [n, c] of circles.entries()) {
    c.section = world.children[n];
    [c.ring, c.title] = c.section.children;
    c.els = new Map([...c.section.querySelectorAll(".bubble")].map((el) => [+el.dataset.id, el]));
  }
  paint(true);
  wake();
  const gone = S.items.filter((i) => i.gone).length;
  $("bin").hidden = !S.editable;
  $("bin").setAttribute("aria-label", `Bin: ${count(gone)}`);
  $("bin-count").textContent = gone || "";
  $("notes").innerHTML = [
    S.editable && looking() && `Looking up ${count(looking(), "link", "links")}…`,
    S.waiting.length && `${S.waiting.length} waiting for your PC: ${S.waiting.slice(0, 5).map(esc).join(", ")}${S.waiting.length > 5 ? "…" : ""}`,
  ].filter(Boolean).join("<br>");
  $("where").textContent = S.editable ? "Editing on this PC" : "";
  for (const el of document.querySelectorAll("[data-new-group], [data-select], [data-auto]")) el.hidden = !S.editable;
  localStorage.setItem("shelfDraft", JSON.stringify([...S.draft]));
  localStorage.setItem("shelfFresh", JSON.stringify(S.fresh));
  $("review").hidden = !S.editable || !S.draft.size;
  $("review-text").textContent = `${count(S.draft.size)} placed${S.fresh.length ? `, ${count(S.fresh.length, "new group", "new groups")}` : ""}. Drag any to adjust.`;
  autoButton();
  renderPanel();
}

const empty = () => (S.locked ? `${S.locked}<br><button type="button" class="btn" data-token>Set up token</button>`
  : S.items.some((i) => !i.gone) ? "Everything is sorted." : "Nothing here yet. Paste links, text or pictures, or send videos here from Sort.");

function bubble(i, c) {
  const on = S.sel.size ? S.sel.has(i.id) : S.picked === `i${i.id}`, words = esc(wordsOf(i));
  return `<button type="button" class="bubble${i.thumb ? " has-pic" : ""}${S.draft.get(i.id) === c.key ? " fresh" : ""}" data-id="${i.id}" data-from="${c.key}" style="width:${sizeOf(i).w}px;font-size:${sizeOf(i).px}px"${on ? ' aria-pressed="true"' : ""} title="${esc(nameOf(i).slice(0, 300))}">
    ${i.thumb ? `<span class="bubble-pic">${img(i.thumb)}</span>${words && `<span class="bubble-title">${words}</span>`}` : `<span class="words">${words}</span>`}</button>`;
}

// --- The panel: what you picked ---
function renderPanel() {
  const el = $("panel");
  const kind = S.picked?.[0], id = S.picked?.slice(1);
  if (S.sel.size) {
    el.innerHTML = `<button type="button" class="link-btn spanel-x" data-close aria-label="Clear the selection">×</button>
      <p class="eyebrow">Selected</p><h2 class="spanel-name">${count(S.sel.size)}</h2>
      <p class="muted">Drag any of them into a circle to move them all.</p>
      <div class="spanel-tools"><button type="button" class="btn-ghost" data-group-them>New group with ${S.sel.size === 1 ? "it" : "them"}</button>
        <button type="button" class="link-btn danger" data-trash>Remove</button></div>`;
  } else if (kind === "i" && itemOf(+id) && !itemOf(+id).gone) {
    const i = itemOf(+id), n = S.digested.get(i.key);
    const pic = i.image || i.thumb, link = (cls, inner) => (i.url ? `<a class="${cls}" href="${esc(safeUrl(i.url))}" target="_blank" rel="noopener">${inner}</a>` : `<div class="${cls}">${inner}</div>`);
    const groups = allGroups().filter((g) => g.items.includes(i.id) || S.draft.get(i.id) === String(g.id));
    const meta = [KIND[i.source] || label(i.source), i.duration ? mmss(i.duration) : "", i.author].filter(Boolean).map(esc).join(" · ");
    el.innerHTML = `<button type="button" class="link-btn spanel-x" data-close aria-label="Close">×</button>
      ${pic ? link(`spanel-pic${i.image ? " whole" : ""}`, img(pic, i.title)) : ""}
      ${i.source === "IMG" && !i.title ? "" : link("spanel-title", esc(nameOf(i)))}
      <p class="muted spanel-meta">${meta}</p>
      ${groups.length ? `<p class="spanel-groups">${groups.map((g) => `<span class="chip">${esc(g.name)}</span>`).join("")}</p>` : ""}
      <div class="spanel-tools">
        ${S.editable ? `<button type="button" class="btn-ghost" data-edit>Edit</button>` : ""}
        ${i.url ? `<a class="btn" href="${esc(safeUrl(i.url))}" target="_blank" rel="noopener">Open ${ICON.out}</a>` : ""}
        ${n ? `<a class="btn-ghost" href="../#/e/${n}">Digested</a>` : S.editable && !KIND[i.source] ? `<button type="button" class="btn-ghost" data-digest>Digest it</button>` : ""}
        ${S.editable ? `<button type="button" class="link-btn danger" data-trash>Remove</button>` : ""}
      </div>`;
  } else if (kind === "g" && circles.some((c) => c.key === id)) {
    const c = circles.find((c) => c.key === id);
    el.innerHTML = `<button type="button" class="link-btn spanel-x" data-close aria-label="Close">×</button>
      <p class="eyebrow">${c.key.startsWith("new") ? "Suggested group" : "Group"}</p><h2 class="spanel-name">${esc(c.name)}</h2>
      <p class="muted">${count(c.items.length)}${S.editable ? " · drag the name to move the circle, or onto another group to merge them" : ""}</p>
      <div class="spanel-tools"><button type="button" class="btn-ghost" data-show>Zoom to it</button>
        ${S.editable && groupOf(id) ? `<button type="button" class="link-btn" data-rename>Rename</button><button type="button" class="link-btn danger" data-delete>Delete group</button>` : ""}</div>`;
  } else if (S.picked === "bin" && S.editable) {
    const gone = S.items.filter((i) => i.gone);
    el.innerHTML = `<button type="button" class="link-btn spanel-x" data-close aria-label="Close">×</button>
      <h2 class="spanel-name">Bin</h2>
      ${gone.length ? `<ul class="bin-list">${gone.map((i) => `<li><span title="${esc(nameOf(i).slice(0, 300))}">${esc(nameOf(i).slice(0, 160))}</span><button type="button" class="link-btn" data-restore="${i.id}">Put back</button></li>`).join("")}</ul>
      <button type="button" class="btn-ghost danger" data-clear-bin>Clear bin</button>` : `<p class="muted">Empty. Drag bubbles onto the bin to remove them.</p>`}`;
  } else {
    S.picked = null;
    el.hidden = true;
  }
  if (S.picked || S.sel.size) el.hidden = false;
  $("bin").setAttribute("aria-expanded", S.picked === "bin");
  preview();
}

// --- The preview: on a wide screen, the page behind the picked link shows on the right ---
const wide = matchMedia("(min-width: 1000px)");
let previewing = localStorage.getItem("shelfPreview") !== "off", shown = "", previewTimer;
const room = () => ($("preview").hidden ? innerWidth : $("preview").offsetLeft); // the width left for the space
// The address a site gives for showing it inside another page, where it has one
function embed(i) {
  const [kind, id, part = "p1"] = i.key.split(":"), u = new URL(i.url);
  if (kind === "YT") return `https://www.youtube.com/embed/${id}`;
  if (kind === "BILI") return `https://player.bilibili.com/player.html?autoplay=0&p=${part.slice(1)}&${/^av/i.test(id) ? `aid=${id.slice(2)}` : `bvid=${id}`}`;
  if (kind === "X") return `https://platform.twitter.com/embed/Tweet.html?theme=dark&id=${id}`;
  if (i.source !== "SEARCH" || !/(^|\.)google\./.test(u.hostname)) return "";
  u.searchParams.set("igu", 1);
  u.searchParams.set("newwindow", 1); // results open in a new tab: most sites refuse to show in here
  return u.href;
}
function preview() {
  const i = previewing && wide.matches && !S.sel.size && S.picked?.[0] === "i" ? itemOf(+S.picked.slice(1)) : null;
  const url = i?.url ? safeUrl(i.url) : "";
  if (url === shown) return;
  shown = url;
  clearTimeout(previewTimer);
  if (url) previewTimer = setTimeout(openPreview, $("preview").hidden ? 350 : 0, i, url); // not under the second click of a double-click
  else {
    $("preview").hidden = true;
    $("preview").querySelector("iframe")?.remove();
    document.body.classList.remove("previewing");
  }
}
async function openPreview(i, url) {
  const box = $("preview"), note = $("preview-note"), frame = document.createElement("iframe");
  box.hidden = false;
  document.body.classList.add("previewing");
  box.querySelector("iframe")?.remove();
  $("preview-link").href = url;
  $("preview-link").innerHTML = `<span>${esc(new URL(url).hostname.replace(/^www\./, ""))}</span> ${ICON.out}`;
  note.textContent = "Loading…";
  uncover(i.id);
  const src = embed(i);
  let page = {}; // the worker knows whether the site refuses; without it, just try
  if (!src && S.editable) page = await fetch(`${LOCAL}/api/shelf/page?id=${i.id}`).then((r) => (r.ok ? r.json() : {})).catch(() => ({}));
  if (shown !== url) return; // another bubble was picked meanwhile
  if (page.html === "") { note.textContent = "This site doesn't allow previews."; return; }
  frame.title = nameOf(i).slice(0, 300);
  // Never allow-top-navigation: a site could replace the Shelf. The still copy runs no scripts at all.
  frame.setAttribute("sandbox", `allow-popups allow-popups-to-escape-sandbox${page.html ? "" : " allow-scripts allow-same-origin allow-forms"}`);
  frame.allow = "fullscreen; encrypted-media; picture-in-picture";
  frame.onload = () => { note.textContent = page.html ? "Still copy: this site doesn't allow live previews" : page.unsure ? "If it stays blank, open it in a tab" : ""; };
  if (page.html) frame.srcdoc = page.html; else frame.src = src || url;
  box.append(frame);
}
// Slides the space so the preview doesn't cover the bubble
function uncover(id) {
  const at = world.querySelector(`.bubble[data-id="${id}"]`)?.getBoundingClientRect();
  const over = at ? at.right + 24 - room() : 0;
  if (over <= 0) return;
  world.style.transition = "transform .25s";
  setTimeout(() => { world.style.transition = ""; }, 300);
  view.x -= over;
  apply();
}
$("preview").addEventListener("click", (ev) => ev.target.closest("[data-close]") && pick(null));
wide.addEventListener("change", preview);

$("panel").addEventListener("click", async (ev) => {
  const kind = S.picked?.[0], id = S.picked?.slice(1);
  if (ev.target.closest("[data-close]")) return pick(null);
  if (ev.target.closest("[data-group-them]")) return newGroup(new Map(S.sel));
  if (ev.target.closest("[data-clear-bin]")) return clearBin();
  const back = ev.target.closest("[data-restore]");
  if (back) await trash([+back.dataset.restore], false);
  else if (ev.target.closest("[data-trash]")) await trash(S.sel.size ? [...S.sel.keys()] : [+id], true);
  else if (kind === "i") {
    const i = itemOf(+id);
    if (ev.target.closest("[data-edit]")) reword(i);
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
    else if (ev.target.closest("[data-rename]")) rename(g);
    else if (ev.target.closest("[data-delete]") && S.fresh.includes(g)) { // only a suggestion: its bubbles go back to Unsorted
      for (const [i, key] of S.draft) if (key === g.id) S.draft.delete(i);
      render();
    } else if (ev.target.closest("[data-delete]") && confirm(`Delete the group "${g.name}"? Its bubbles stay on the Shelf.`)) {
      edit("delete", { id: g.id }).then((ok) => ok && pick(null));
    }
  }
});

// --- Auto-sort: the AI's choices are only a draft, with a bright border, until you confirm them ---
function autoButton() {
  const el = document.querySelector("[data-auto]");
  el.textContent = S.sorting ? "Sorting…" : "Auto-sort";
  el.disabled = S.sorting || S.draft.size || !circles[0].items.length;
}
async function autoSort() {
  S.sorting = true;
  autoButton();
  try {
    let job = await localPost("/api/shelf/assign", {}); // one already running, from before a refresh, goes on
    while (job.state === "running") {
      await new Promise((done) => setTimeout(done, 1500));
      job = await (await fetch(`${LOCAL}/api/shelf/job`)).json();
    }
    if (job.state !== "done") throw new Error(job.message || "The worker restarted. Try again.");
    while (gesture) await new Promise((done) => setTimeout(done, 200)); // redrawing now would drop what is being dragged
    S.draft = new Map(job.result.placed);
    S.fresh = job.result.new.map((g) => ({ ...g, items: [] }));
    setShelf({ items: S.items, groups: S.groups, places: S.places }); // drops what you sorted yourself meanwhile
    toast(S.draft.size ? `Placed ${S.draft.size} of ${S.draft.size + circles[0].items.filter((i) => !S.draft.has(i.id)).length}. The rest stay Unsorted.` : "The AI wasn't sure where any of them go.");
  } catch (e) {
    toast(`Not sorted: ${failure(e)}`);
  }
  S.sorting = false;
  render();
  if (S.draft.size) fit();
}
$("review").addEventListener("click", async (ev) => {
  const draft = new Map(S.draft), fresh = S.fresh;
  if (ev.target.closest("[data-cancel]")) {
    S.draft.clear();
    render();
    toast(`Put back: ${count(draft.size)}`, () => { [S.draft, S.fresh] = [draft, fresh]; setShelf({ items: S.items, groups: S.groups, places: S.places }); render(); });
  } else if (ev.target.closest("[data-confirm]")) {
    const groups = {}, before = {}, old = new Set(S.groups.map((g) => g.id));
    for (const [id, key] of draft) {
      if (key.startsWith("new")) continue;
      before[key] ??= groupOf(key).items;
      (groups[key] ??= [...before[key]]).push(id);
    }
    const made = fresh.map((g) => asNew(g, [...draft].filter(([, key]) => key === g.id).map(([id]) => id)));
    const s = await edit("regroup", { groups, new: made });
    if (s) toast(`Sorted: ${count(draft.size)}`, () => edit("regroup", { groups: before, drop: s.groups.map((g) => g.id).filter((id) => !old.has(id)) }));
  }
});

const asNew = (g, items) => ({ name: g.name, items, x: rooms.get(g.id).tx, y: rooms.get(g.id).ty });
// Bubbles from saved groups dropped into a suggested one: such moves save at once, so the group has to exist from now on
async function moveIntoFresh(bubbles, g) {
  const groups = {};
  for (const [id, from] of bubbles) groups[from] = (groups[from] || groupOf(from).items).filter((n) => n !== id);
  const s = await edit("regroup", { groups, new: [asNew(g, [...bubbles.keys()])] });
  if (!s) return;
  const made = s.groups.at(-1);
  for (const [id, key] of S.draft) if (key === g.id) S.draft.set(id, String(made.id)); // the AI's own still wait for Confirm
  pick(null);
  render();
  toast(`Saved the group ${made.name} with: ${called([...bubbles.keys()])}`);
}

// A group dropped onto another goes into it. What Auto-sort put in either still waits for Confirm.
async function merge(from, into) {
  const a = groupOf(from), b = groupOf(into), { bx, by } = rooms.get(from), items = b.items;
  const draft = S.draft, fresh = S.fresh, isFresh = fresh.includes(b);
  S.draft = new Map([...draft].map(([id, key]) => [id, key === from ? into : key]));
  let now = into; // the merged group; saving a suggested one gives it a number
  if (!fresh.includes(a)) {
    const s = await edit("regroup", { groups: isFresh ? {} : { [into]: [...items, ...a.items] }, new: isFresh ? [asNew(b, a.items)] : [], drop: [a.id] });
    if (!s) { [S.draft, S.fresh] = [draft, fresh]; return render(); }
    if (isFresh) now = String(s.groups.at(-1).id);
    for (const [id, key] of S.draft) if (key === into) S.draft.set(id, now);
  }
  pick(null);
  render();
  toast(`Merged ${a.name} into ${b.name}`, async () => {
    const merged = S.draft, kept = S.fresh;
    S.draft = new Map([...merged].map(([id, key]) => [id, key !== now ? key : draft.get(id) === from ? from : into]));
    S.fresh = fresh;
    if (fresh.includes(a)) return render();
    const back = { id: a.id, name: a.name, items: a.items, x: bx, y: by };
    if (!(await edit("regroup", { groups: isFresh ? {} : { [into]: items }, new: [back], drop: isFresh ? [+now] : [] }))) { [S.draft, S.fresh] = [merged, kept]; render(); }
  }, 12000); // a merge is hard to redo by hand
}

const called = (ids) => (ids.length > 1 ? count(ids.length) : nameOf(itemOf(ids[0])).slice(0, 80));
// Change a bubble's words, or a group's name, in a box right over it.
function reword(i, words = i.title || (i.source === "IMG" ? "" : nameOf(i))) {
  const bubble = world.querySelector(`.bubble[data-id="${i.id}"]`), old = i.title;
  typeOver(bubble.querySelector(".words, .bubble-title") || bubble, "Words of this bubble", words, old, async (title) => {
    if (await edit("retitle", { id: i.id, title })) toast(`Changed to: ${title.slice(0, 80)}`, old ? () => edit("retitle", { id: i.id, title: old }) : null);
    else if (itemOf(i.id)) reword(itemOf(i.id), title); // not saved: what was typed is still there
  }, i.source === "TEXT");
}
function rename(g, words = g.name) {
  const old = g.name;
  typeOver(rooms.get(String(g.id)).title, "Name of this group", words, old, async (typed) => {
    const name = typed.replace(/\s+/g, " ").slice(0, 40).trim(); // as the worker does
    if (S.fresh.includes(g)) { g.name = name; render(); } // Auto-sort's suggestion: not on the PC yet
    else if (await edit("rename", { id: g.id, name })) toast(`Renamed to: ${name}`, () => edit("rename", { id: g.id, name: old }));
    else if (groupOf(g.id)) rename(groupOf(g.id), name);
  });
}
// Enter or a click elsewhere saves, Esc doesn't. lines: Shift+Enter starts a new line.
function typeOver(target, label, words, old, save, lines) {
  const at = target.getBoundingClientRect(), box = document.createElement("textarea");
  box.className = "reword";
  box.setAttribute("aria-label", label);
  box.value = words;
  box.rows = 1;
  document.body.append(box);
  const size = () => { // as wide as the words, then as high
    const w = Math.min(innerWidth - 24, 560, Math.max(at.width, 200, measured(FONT, box.value) * (18 / 22) + 60));
    box.style.width = `${w}px`;
    box.style.height = "0";
    box.style.height = `${Math.min(innerHeight / 2, box.scrollHeight + 6)}px`; // 6: its border
    box.style.left = `${Math.max(12, Math.min(innerWidth - w - 12, at.x + at.width / 2 - w / 2))}px`;
    box.style.top = `${Math.max(12, Math.min(innerHeight - box.offsetHeight - 12, at.y + at.height / 2 - box.offsetHeight / 2))}px`;
  };
  size();
  box.focus();
  let open = true;
  const close = (keep) => {
    if (!open) return;
    open = false;
    const title = box.value.trim();
    box.remove();
    if (keep && title && !(title === words.trim() && title === (old || title))) save(title);
  };
  box.addEventListener("input", size);
  box.addEventListener("blur", () => {
    if (document.activeElement?.tagName === "IFRAME") setTimeout(() => box.focus()); // the preview took it while loading
    else if (document.hasFocus()) close(true); // not when switching to another window
  });
  box.addEventListener("keydown", (ev) => {
    if (ev.isComposing) return; // Enter picks the characters while typing Chinese
    if (ev.key === "Enter" && !(ev.shiftKey && lines)) { ev.preventDefault(); close(true); }
    else if (ev.key === "Escape") close(false);
  });
  space.addEventListener("wheel", () => close(true), { once: true }); // it would no longer be over its bubble
}
$("bin").addEventListener("click", () => pick(S.picked === "bin" ? null : "bin"));
// Into the Bin (on), or back to where it was
async function trash(all, on) {
  const ids = all.filter((id) => !!itemOf(id).gone !== on), what = called(ids);
  if (!(await edit("trash", { ids, on }))) return;
  if (S.picked !== "bin") pick(null);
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
  world.style.setProperty("--edge", `${Math.max(4, Math.min(12, 2.2 / view.k))}px`); // Auto-sort's border, visible from afar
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
  const w = room(), h = innerHeight, top = $("review").hidden ? 90 : 150; // under the header, and the Auto-sort bar
  const k = Math.min(maxK, Math.max(0.08, Math.min(w / (x1 - x0), (h - top) / (y1 - y0)) * 0.9));
  view = { k, x: w / 2 - ((x0 + x1) / 2) * k, y: top + (h - top) / 2 - ((y0 + y1) / 2) * k };
  apply();
}
function fit() {
  if (!circles.length) return;
  frame(Math.min(...circles.map((c) => c.tx - c.goal)), Math.min(...circles.map((c) => c.ty - c.goal - 60)),
    Math.max(...circles.map((c) => c.tx + c.goal)), Math.max(...circles.map((c) => c.ty + c.goal)));
}
function showCircle(key) {
  const c = circles.find((c) => c.key === key);
  if (c) frame(c.tx - c.goal, c.ty - c.goal - 60, c.tx + c.goal, c.ty + c.goal, 1.5);
}

space.addEventListener("wheel", (ev) => {
  ev.preventDefault();
  zoomAt(ev.clientX, ev.clientY, Math.exp(-ev.deltaY * (ev.ctrlKey ? 0.01 : 0.0015))); // ctrl: a trackpad pinch
}, { passive: false });
document.querySelector(".space-tools").addEventListener("click", (ev) => {
  const z = ev.target.closest("[data-zoom]")?.dataset.zoom;
  if (z === "fit") fit();
  else if (z) zoomAt(room() / 2, innerHeight / 2, z === "in" ? 1.4 : 1 / 1.4);
  if (ev.target.closest("[data-new-group]")) newGroup();
  if (ev.target.closest("[data-auto]")) autoSort();
  if (ev.target.closest("[data-select]")) boxing(!S.boxing);
  const eye = ev.target.closest("[data-preview]");
  if (eye) {
    previewing = !previewing;
    localStorage.setItem("shelfPreview", previewing ? "on" : "off");
    eye.setAttribute("aria-pressed", previewing);
    preview();
  }
});
function boxing(on) {
  S.boxing = on;
  document.querySelector("[data-select]").setAttribute("aria-pressed", on);
  space.classList.toggle("boxing", on);
}
async function newGroup(bubbles) {
  const name = prompt("Group name");
  const [x, y] = toWorld(room() / 2, innerHeight / 2);
  if (!name || !name.trim()) return;
  const s = await edit("create", { name, x, y });
  if (!s) return;
  const g = s.groups.at(-1);
  if (bubbles) await move(bubbles, String(g.id));
  const c = circles.find((c) => c.key === String(g.id)), sx = c.tx * view.k + view.x, sy = c.ty * view.k + view.y;
  if (sx < 0 || sy < 90 || sx > room() || sy > innerHeight) fit(); // pushed off screen by the circles already there
}

// A dragged bubble pushes the others in the circle under it, as one of them that only follows the pointer.
function carry(g, wx, wy, binned) {
  const over = binned ? null : circleAt(wx, wy, g.radii);
  if (over !== g.over) {
    if (g.over) { g.over.guest = null; warm(g.over, 0.3); }
    g.over = over;
    for (const c of circles) c.section.classList.toggle("drop", c === over && [...g.bubbles.values()].some((from) => from !== c.key));
  }
  $("bin").classList.toggle("drop", binned);
  g.el.style.translate = `${wx}px ${wy}px`;
  if (over) {
    over.guest = Object.assign(over.guest || sizeOf(itemOf(+g.el.dataset.id)), { x: wx - over.x, y: wy - over.y });
    warm(over, 0.25);
  }
  wake();
}
const onBin = (ev) => { const r = $("bin").getBoundingClientRect(); return ev.clientX > r.left - 12 && ev.clientX < r.right + 12 && ev.clientY > r.top - 12 && ev.clientY < r.bottom + 12; };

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
      gesture.radii = new Map(circles.map((c) => [c.key, c.r + 20])); // a circle grows round what is held over it, not after it
      for (const [id, key] of gesture.bubbles) { rooms.get(key).bodies.delete(id); warm(rooms.get(key), 0.4); }
    } else if (gesture.type === "circle") {
      gesture.el.classList.add("held");
      gesture.at = [rooms.get(gesture.key).x, rooms.get(gesture.key).y];
      gesture.others = gesture.key === "loose" ? [] : spread(circles.filter((c) => c.key !== gesture.key)).filter((c) => c.key !== "loose"); // where they rest with it out of the way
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
  else if (gesture.type === "circle") {
    const c = rooms.get(gesture.key);
    c.held = [gesture.at[0] + (ev.clientX - gesture.start[0]) / view.k, gesture.at[1] + (ev.clientY - gesture.start[1]) / view.k];
    const within = ([x, y]) => gesture.others.find((o) => Math.hypot(x - o.x, y - o.y) < 0.8 * o.r)?.key; // well inside: at the edge it only pushes
    c.into = within(toWorld(ev.clientX, ev.clientY)) || within(c.held) || null;
    c.section.classList.toggle("merging", !!c.into);
    c.title.dataset.into = c.into ? ` → ${groupOf(c.into).name}` : "";
    for (const o of circles) o.section.classList.toggle("drop", o.key === c.into);
    wake();
  }
  else if (gesture.type === "bubble") carry(gesture, ...toWorld(ev.clientX, ev.clientY), onBin(ev));
});
const circleAt = (wx, wy, radii) => circles.find((c) => Math.hypot(wx - c.x, wy - c.y) < Math.min(c.r, radii.get(c.key)));

function endGesture(ev) {
  if (!pointers.delete(ev.pointerId) || !gesture) return;
  const g = gesture;
  const rest = [...pointers.values()][0];
  gesture = rest ? { type: "pan", start: rest, last: rest } : null; // pinch down to one finger: keep panning
  if (!moved || g.type === "pinch" || g.type === "pan") return;
  if (g.type === "circle") rooms.get(g.key).into ? merge(g.key, rooms.get(g.key).into) : placed();
  else if (g.type === "bubble") {
    const at = toWorld(ev.clientX, ev.clientY), binned = ev.type === "pointerup" && onBin(ev);
    let n = 0;
    for (const id of g.bubbles.keys()) dropped.set(id, [at[0] + 9 * Math.sqrt(n) * Math.cos(n * 2.4), at[1] + 9 * Math.sqrt(n) * Math.sin(n++ * 2.4)]); // several burst out from here
    $("bin").classList.remove("drop");
    move(g.bubbles, binned ? "bin" : circleAt(...at, g.radii)?.key || "loose");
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
async function placed() { // the circle settles where there is room, and so do those it pushed
  aim();
  const old = S.places;
  S.places = Object.fromEntries(circles.map((c) => [c.key, [Math.round(c.tx), Math.round(c.ty)]]));
  for (const c of circles) [c.held, c.bx, c.by] = [null, ...S.places[c.key]];
  for (const g of S.fresh) { g.at = S.places[g.id]; delete S.places[g.id]; } // not on the PC yet
  wake();
  if (!(await edit("place", { places: S.places }))) { S.places = old; render(); }
}
space.addEventListener("pointerup", endGesture);
space.addEventListener("pointercancel", (ev) => { moved = false; gesture?.type === "box" && gesture.el?.remove(); endGesture(ev); render(); });

// Clicks pick: a bubble or a circle's name shows in the panel; empty space clears it. A drag isn't a click.
space.addEventListener("click", (ev) => {
  if (moved) return;
  const b = ev.target.closest(".bubble"), name = ev.target.closest(".circle-name");
  if (b && S.editable && (ev.shiftKey || S.boxing)) return toggle(b);
  pick(b ? `i${b.dataset.id}` : name ? `g${name.dataset.group}` : null);
});
space.addEventListener("dblclick", (ev) => {
  const b = ev.target.closest(".bubble"), g = groupOf(ev.target.closest(".circle-name")?.dataset.group);
  if (g && S.editable) return rename(g);
  const i = b && itemOf(+b.dataset.id);
  if (i?.url) window.open(safeUrl(i.url), "_blank", "noopener");
  else if (i && S.editable) reword(i); // nothing to open: change its words
});

// Bubbles (id -> circle each came from) dropped into a circle, or on empty space: out of their groups.
async function move(bubbles, to) {
  const groups = {}, before = {};
  if (to === "bin") return trash([...bubbles.keys()], true);
  if (S.draft.size) { // reviewing Auto-sort: its bubbles, and unsorted ones, wait for Confirm too
    const rest = new Map();
    for (const [id, from] of bubbles) {
      if (from !== "loose" && S.draft.get(id) !== from) rest.set(id, from);
      else if (to === "loose") S.draft.delete(id);
      else S.draft.set(id, to);
    }
    if (!rest.size) { S.sel.clear(); return render(); }
    bubbles = rest;
    if (S.fresh.includes(groupOf(to))) return moveIntoFresh(bubbles, groupOf(to));
  }
  for (const g of S.groups) {
    const key = String(g.id);
    const now = new Set(g.items);
    for (const [id, from] of bubbles) {
      if (key === to) now.add(id);
      else if (key === from) now.delete(id);
    }
    if (now.size !== g.items.length) { groups[key] = [...now]; before[key] = g.items; }
  }
  if (!Object.keys(groups).length) return render(); // it stays in its circle, where it was dropped
  if (!(await edit("regroup", { groups }))) return;
  pick(null);
  const what = called([...bubbles.keys()]);
  toast(to === "loose" ? `Taken out of the group: ${what}` : `Moved to ${groupOf(to).name}: ${what}`, () => edit("regroup", { groups: before }));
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
  else if (ev.key === "F2" && S.editable && S.picked?.[0] === "i") { ev.preventDefault(); reword(itemOf(+S.picked.slice(1))); }
  else if (ev.key === "F2" && S.editable && S.picked?.[0] === "g" && groupOf(S.picked.slice(1))) { ev.preventDefault(); rename(groupOf(S.picked.slice(1))); }
  else if (ev.key === "+" || ev.key === "=") zoomAt(room() / 2, innerHeight / 2, 1.4);
  else if (ev.key === "-") zoomAt(room() / 2, innerHeight / 2, 1 / 1.4);
  else if (ev.key === "0") fit();
});
let inPreview = false; // coming back from the preview is no reason to reload: it would redraw the button being pressed
addEventListener("blur", () => { inPreview = document.activeElement?.tagName === "IFRAME"; });
addEventListener("focus", () => { if (!gesture && !inPreview) load(); inPreview = false; });
document.querySelector("[data-preview]").setAttribute("aria-pressed", previewing);
addEventListener("token", load);
if (view) apply();
Promise.all([FONT, NAME].map((f) => document.fonts.load(f))).catch(() => {}).then(load); // widths are measured with it
