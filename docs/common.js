// Shared by the Digest and Shelf pages (loaded first): links, the worker on your PC, GitHub, toasts.
const REPO = "LuBolin/digest";
const OWNER = REPO.split("/")[0];
const SHELF_REPO = `${OWNER}/shelf-data`; // private: the Shelf's data, and issues from other devices
const LOCAL = "http://localhost:8790"; // the worker on your PC: edits and AI jobs go through it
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
const svg = (d, extra = "") => `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true" ${extra}>${d}</svg>`;
const ICON = {
  play: svg('<path d="M8 5.5v13l10-6.5z" fill="currentColor" stroke="none"/>'),
  arrow: svg('<path d="M5 12h14M13 6l6 6-6 6"/>'),
  out: svg('<path d="M14 5h5v5M19 5l-8 8M18 14v5H5V6h5"/>'),
  plus: svg('<path d="M12 5v14M5 12h14"/>'),
  spark: svg('<path d="M12 4l1.6 4.8L18.5 10l-4.9 1.4L12 16l-1.6-4.6L5.5 10l4.9-1.2z"/><path d="M18 16v4M16 18h4"/>'),
  search: svg('<circle cx="10.5" cy="10.5" r="6"/><path d="M15 15l5 5"/>'),
  check: svg('<rect x="4" y="4" width="16" height="16" rx="4"/><path d="M8.5 12.5l2.5 2.5 4.5-5"/>'),
};
const $ = (id) => document.getElementById(id);

// Owner mode: Add and editing. Remembered per device; the copy served by the worker on your PC is always yours.
if (location.origin === LOCAL) localStorage.setItem("digestOwner", "1");
document.body.classList.toggle("is-owner", !!localStorage.getItem("digestOwner"));
// A GitHub token saved on this device lets Add open the issue itself, PC on or off, and the Shelf be read.
const token = () => localStorage.getItem("digestToken") || "";
document.body.classList.toggle("has-token", !!token());

let toastTimer;
function toast(msg, undo) {
  const el = $("toast");
  el.innerHTML = `<span>${esc(msg)}</span>${undo ? `<button type="button" class="link-btn">Undo</button>` : ""}`;
  el.hidden = false;
  if (undo) el.querySelector("button").onclick = () => { el.hidden = true; undo(); };
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), 6000);
}

// A POST to the worker on this PC; throws with the worker's message, or TypeError when it can't be reached.
async function localPost(path, body) {
  const r = await fetch(`${LOCAL}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = await r.json().catch(() => ({ error: `HTTP ${r.status}` }));
  if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
  return data;
}
const failure = (e) => (e instanceof TypeError ? "Can't reach the worker on your PC." : e.message);

// An issue opened with this device's token. Returns the issue.
async function newIssue(fields, repo = REPO) {
  const r = await fetch(`https://api.github.com/repos/${repo}/issues`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token()}`, Accept: "application/vnd.github+json" },
    body: JSON.stringify(fields),
  });
  const data = await r.json().catch(() => ({}));
  if ([401, 403, 404].includes(r.status)) throw new Error("GitHub refused the token. Set it up again.");
  if (!r.ok) throw new Error(data.message || `HTTP ${r.status}`);
  return data;
}

// A file of the private Shelf repo, read with this device's token.
const shelfFile = (path) => fetch(`https://api.github.com/repos/${SHELF_REPO}/contents/${path}`,
  { headers: { Authorization: `Bearer ${token()}`, Accept: "application/vnd.github.raw+json" }, cache: "no-cache" });

// Put a link on the Shelf: through the worker when it's reachable (onPC), else as an issue in the Shelf's repo,
// which the worker picks up within a minute of your PC being on. Returns what happened, for the toast.
async function shelfAdd(link, onPC) {
  if (onPC) {
    const d = await localPost("/api/shelf/link", link);
    return { text: d.dup ? "Already on the Shelf" : "Adding to the Shelf…", state: d };
  }
  return shelfIssue(link.title || link.url, link.url);
}
async function shelfIssue(title, body) {
  const fields = { title: title.slice(0, 200), body };
  if (token()) {
    await newIssue(fields, SHELF_REPO);
    return { text: "Sent to the Shelf. Your PC adds it." };
  }
  window.open(`https://github.com/${SHELF_REPO}/issues/new?${new URLSearchParams(fields)}`, "_blank", "noopener");
  return { text: "Confirm on GitHub. Your PC adds it to the Shelf." };
}

// The token dialog, on both pages. A "token" event follows when it changes.
document.body.insertAdjacentHTML("beforeend", `<dialog id="token" aria-labelledby="token-title">
  <form id="token-form" method="dialog">
    <div class="sheet-head">
      <h2 id="token-title" class="display">GitHub token</h2>
      <button type="button" class="link-btn" id="token-cancel">Cancel</button>
    </div>
    <ol class="steps">
      <li><a id="token-new" target="_blank" rel="noopener">Create a token</a>. Under Repository access, pick <b>Only select repositories</b>, then both <b>digest</b> and <b>shelf-data</b>. The permissions are already set.</li>
      <li>Paste it here. It stays in this browser only.</li>
    </ol>
    <input id="token-value" class="token-input" type="password" autocomplete="off" spellcheck="false" placeholder="github_pat_…" aria-label="GitHub token">
    <p id="token-msg" class="hint" role="status"></p>
    <div class="suggest-actions">
      <button type="button" class="btn-ghost" id="token-forget">Remove</button>
      <button class="btn">Save</button>
    </div>
  </form>
</dialog>`);
function openToken() {
  const q = new URLSearchParams({ name: "Digest and Shelf", description: "Lets this device add links, and read the private Shelf.", target_name: OWNER, expires_in: "366", issues: "write", contents: "read" });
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
  caches.delete("shelf-pics"); // private pictures this device kept
  $("token").close();
  toast("Token removed from this device");
  dispatchEvent(new Event("token"));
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
  localStorage.setItem("digestOwner", "1"); // only the owner's token gets this far
  document.body.classList.add("has-token", "is-owner");
  $("token").close();
  toast((await shelfFile("shelf.json").catch(() => null))?.ok ? "Token saved. Digest and Shelf both work here now."
    : "Token saved, but it can't read the Shelf: give it the shelf-data repo and Contents: Read-only.");
  dispatchEvent(new Event("token"));
});
