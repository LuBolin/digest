// Shared by the Digest and Shelf pages (loaded first): links, the worker on your PC, GitHub, toasts.
const REPO = "LuBolin/digest";
const OWNER = REPO.split("/")[0];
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
  check: svg('<rect x="4" y="4" width="16" height="16" rx="4"/><path d="M8.5 12.5l2.5 2.5 4.5-5"/>'),
};
const $ = (id) => document.getElementById(id);

// Owner mode: Add and editing. Remembered per device; the copy served by the worker on your PC is always yours.
if (location.origin === LOCAL) localStorage.setItem("digestOwner", "1");
document.body.classList.toggle("is-owner", !!localStorage.getItem("digestOwner"));
// A GitHub token saved on this device lets Add open the issue itself, PC on or off.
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
async function newIssue(fields) {
  const r = await fetch(`https://api.github.com/repos/${REPO}/issues`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token()}`, Accept: "application/vnd.github+json" },
    body: JSON.stringify(fields),
  });
  const data = await r.json().catch(() => ({}));
  if ([401, 403, 404].includes(r.status)) throw new Error("GitHub refused the token. Set it up again.");
  if (!r.ok) throw new Error(data.message || `HTTP ${r.status}`);
  return data;
}

// Put a link on the Shelf: through the worker when it's reachable (onPC), else as an issue labelled shelf,
// which the worker picks up within a minute of your PC being on. Returns what happened, for the toast.
async function shelfAdd(link, onPC) {
  if (onPC) {
    const d = await localPost("/api/shelf/link", link);
    return { text: d.dup ? "Already on the Shelf" : "Adding to the Shelf…", state: d };
  }
  const fields = { title: link.title || link.url, body: link.url, labels: ["shelf"] };
  if (token()) {
    const issue = await newIssue(fields);
    return { text: `Sent to the Shelf (issue #${issue.number}). Your PC adds it.` };
  }
  const q = new URLSearchParams(fields);
  window.open(`https://github.com/${REPO}/issues/new?${q}`, "_blank", "noopener");
  return { text: "Confirm on GitHub. Your PC adds it to the Shelf." };
}
