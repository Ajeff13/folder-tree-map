"use strict";
const { Plugin, ItemView, PluginSettingTab, Setting, Modal, Menu, Notice, Scope, debounce, setIcon } = require("obsidian");
const fs = require("fs");
const nodePath = require("path");

const VIEW_TYPE = "folder-tree-map";
const DEFAULTS = {
  everything: true,      // opening a folder shows its files too; false = folders only
  colorLevel: 2,         // root = 1; 0 = off
  metric: "files",       // what dot size shows: "files" | "size"
  fileStyle: "badge",    // how files are drawn: "badge" | "page" | "icons"
  follow: true,          // glide to whatever was just opened or closed
  minimap: true,
  fx: true,              // master switch for the effects below
  fxMotion: true,        // rows slide when folders open and close
  fxPulse: true,         // ripple where a file was just added or changed
  fxPath: true,          // light up the route to the root under the mouse
  fxGlow: true,          // soft glow on recent items
  fxGrid: true,          // dotted background
  zoom: 1,
  freshHours: 24,
  recentDays: 7,
  ignore: "node_modules, __pycache__, venv",
  autoColors: {},        // folder path -> palette index (kept so colors never shuffle)
  customColors: {},      // folder path -> hex
  details: { dirs: true, files: true, size: false, age: true, fileSize: true, fileAge: true, empty: true },
  open: {},              // folder path -> is it open
};
const PALETTE = ["#4c8dff", "#f0803c", "#2fae66", "#d64f9a", "#c9a013", "#8b6cf0",
  "#17a9b8", "#e5534b", "#7fa32b", "#b0764a", "#c56be0", "#5d8a9e"];
const ROW = 28, TOP = 14, LEFT = 30, GAP = 46, HEAD = 24, MAP_PAD = 7, HOUR = 36e5;
const SYSTEM_FILES = new Set(["desktop.ini", "thumbs.db", "ehthumbs.db"]); // hidden Windows files
const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });

/* ---------- logic (no UI) ---------- */

function paletteColor(i) {
  return i < PALETTE.length ? PALETTE[i] : `hsl(${Math.round((i * 137.508) % 360)}, 58%, 55%)`;
}

// Reads the disk directly: Obsidian's own index can leave out file types it doesn't support,
// which would make folders look empty when they are not.
async function scan(base, ignored, rel = "", level = 1, name = nodePath.basename(base)) {
  const node = { name, path: rel, level, folder: true, folders: [], files: [], fileCount: 0, size: 0, latest: 0, note: "" };
  let entries;
  try {
    entries = await fs.promises.readdir(nodePath.join(base, rel), { withFileTypes: true });
  } catch (e) {
    node.note = "can't read";
    return node;
  }
  await Promise.all(entries.map(async (e) => {
    if (e.name.startsWith(".") || SYSTEM_FILES.has(e.name.toLowerCase())) return;
    const p = rel ? rel + "/" + e.name : e.name;
    if (e.isDirectory()) {
      if (ignored.has(e.name.toLowerCase())) {
        node.folders.push({ name: e.name, path: p, level: level + 1, folder: true, folders: [], files: [], fileCount: 0, size: 0, latest: 0, note: "not scanned" });
      } else node.folders.push(await scan(base, ignored, p, level + 1, e.name));
    } else if (e.isFile()) {
      try {
        const s = await fs.promises.stat(nodePath.join(base, p));
        // A copied-in file keeps its old modified date, so creation date counts too.
        node.files.push({ name: e.name, path: p, level: level + 1, folder: false, size: s.size, latest: Math.max(s.mtimeMs, s.birthtimeMs || 0) });
      } catch (err) { /* deleted while scanning */ }
    } else if (e.isSymbolicLink()) {
      node.files.push({ name: e.name, path: p, level: level + 1, folder: false, size: 0, latest: 0, note: "link" });
    }
  }));
  node.folders.sort(byName);
  node.files.sort(byName);
  node.fileCount = node.files.length;
  for (const f of node.files) { node.size += f.size; node.latest = Math.max(node.latest, f.latest); }
  for (const f of node.folders) { node.fileCount += f.fileCount; node.size += f.size; node.latest = Math.max(node.latest, f.latest); }
  return node;
}

function walkFolders(node, fn) { fn(node); node.folders.forEach((c) => walkFolders(c, fn)); }

// Gives each folder on the chosen level a palette color. Existing assignments are never changed.
function assignColors(root, level, auto) {
  const targets = [];
  walkFolders(root, (n) => { if (n.level === level) targets.push(n.path); });
  const used = new Set(targets.filter((p) => p in auto).map((p) => auto[p]));
  let changed = false, i = 0;
  for (const p of targets) {
    if (p in auto) continue;
    while (used.has(i)) i++;
    auto[p] = i; used.add(i); changed = true;
  }
  return changed;
}

const isOpen = (n, s) => (n.path in s.open ? s.open[n.path] : n.level <= 2);
const hasInside = (n) => n.folders.length + n.files.length > 0;
const canOpen = (n, s) => n.folders.length > 0 || (s.everything && n.files.length > 0);

// Every word must appear somewhere in the path, and at least one in the item's own name.
// "machine week 3" finds the week 3 folder inside Machine Design.
function search(root, query) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return null;
  const hits = new Set(), keep = new Set();
  const visit = (n) => {
    const name = n.name.toLowerCase(), path = n.path.toLowerCase();
    let found = n.level > 1 && words.some((w) => name.includes(w)) && words.every((w) => path.includes(w));
    if (found) hits.add(n);
    if (n.folder) for (const k of [...n.folders, ...n.files]) if (visit(k)) found = true;
    if (found) keep.add(n);
    return found;
  };
  visit(root);
  keep.add(root);
  return { hits, keep };
}

// Flattens the visible tree. A parent sits on the same row as its first child.
function layout(root, s, found) {
  const items = [];
  let row = 0;
  const visit = (n, parent, inherited) => {
    let color = inherited;
    if (n.folder) {
      if (n.level === s.colorLevel && n.path in s.autoColors) color = paletteColor(s.autoColors[n.path]);
      if (s.customColors[n.path]) color = s.customColors[n.path];
    }
    const item = { node: n, parent, color, row, lastChildRow: -1, lastKid: null };
    items.push(item);
    const kids = !n.folder ? [] : found ? [...n.folders, ...n.files].filter((k) => found.keep.has(k)) : !isOpen(n, s) ? [] : s.everything ? [...n.folders, ...n.files] : n.folders;
    if (!kids.length) { row++; return item; }
    for (const k of kids) { item.lastKid = visit(k, item, color); item.lastChildRow = item.lastKid.row; }
    return item;
  };
  visit(root, null, null);
  return { items, rows: row };
}

function recency(latest, now, s) {
  if (!latest) return "none";
  if (now - latest <= s.freshHours * HOUR) return "fresh";
  if (now - latest <= s.recentDays * 24 * HOUR) return "recent";
  return "old";
}

function ago(t, now) {
  const m = Math.max(0, (now - t) / 6e4);
  if (m < 1) return "just now";
  if (m < 60) return Math.floor(m) + "m ago";
  if (m < 1440) return Math.floor(m / 60) + "h ago";
  if (m < 1440 * 60) return Math.floor(m / 1440) + "d ago";
  if (m < 1440 * 730) return Math.floor(m / 43800) + "mo ago";
  return Math.floor(m / 525600) + "y ago";
}

function bytes(b) {
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (b >= 1000 && i < 4) { b /= 1024; i++; }
  return (i && b < 10 ? b.toFixed(1) : Math.round(b)) + " " + u[i];
}

const plural = (n, w) => `${n.toLocaleString()} ${w}${n === 1 ? "" : "s"}`;

// The small grey text after a name. s.details says which parts are wanted.
function describe(n, s, now) {
  if (n.note) return n.note;
  const d = s.details, parts = [];
  if (!n.folder) {
    if (n.size ? d.fileSize : d.empty) parts.push(n.size ? bytes(n.size) : "empty");
    if (d.fileAge) parts.push(ago(n.latest, now));
  } else if (!hasInside(n)) {
    if (d.empty) parts.push("empty");
  } else {
    if (d.dirs && n.folders.length) parts.push(plural(n.folders.length, "folder"));
    if (!n.fileCount) { if (d.empty) parts.push("no files"); }
    else {
      if (d.files) parts.push(plural(n.fileCount, "file"));
      if (d.size) parts.push(bytes(n.size));
      if (d.age) parts.push(ago(n.latest, now));
    }
  }
  return parts.join(" · ");
}

// Moves saved state along when a folder is renamed or moved inside Obsidian.
function renamePaths(map, from, to) {
  for (const k of Object.keys(map)) {
    if (k === from || k.startsWith(from + "/")) { map[to + k.slice(from.length)] = map[k]; delete map[k]; }
  }
}

// Only documents open on click. Scripts and programs would RUN, so those are shown in Explorer instead.
const SAFE_OPEN = new Set(("doc docx xls xlsx ppt pptx odt ods odp rtf txt csv tsv json xml yaml yml toml ini log html htm " +
  "pdf epub png jpg jpeg gif webp svg bmp tif tiff heic mp3 wav m4a flac ogg mp4 mov mkv webm avi zip 7z rar tex bib ipynb").split(" "));

// Paths of files that are new or changed between two scans.
function changedFiles(before, after) {
  const old = new Map(), out = [];
  walkFolders(before, (n) => n.files.forEach((f) => old.set(f.path, f.latest)));
  walkFolders(after, (n) => n.files.forEach((f) => { if (old.get(f.path) !== f.latest) out.push(f.path); }));
  return out;
}

/* ---------- changing files on disk ---------- */

const parentOf = (p) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
const joinRel = (dir, name) => (dir ? dir + "/" + name : name);
// An empty file of these types is broken, not blank.
const NEEDS_APP = new Set("docx xlsx pptx pdf odt ods odp png jpg jpeg gif webp mp3 mp4 mov zip 7z rar".split(" "));

// Returns what is wrong with a name, or "" if it is fine on Windows.
function nameProblem(name) {
  if (!name) return "Type a name.";
  if (/[\\/:*?"<>|\x00-\x1f]/.test(name)) return 'A name can\'t contain \\ / : * ? " < > |';
  if (/[. ]$/.test(name)) return "A name can't end with a dot or a space.";
  if (name.startsWith(".")) return "Names starting with a dot are hidden from this map.";
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)) return "Windows reserves that name.";
  return "";
}

const exists = (full) => fs.promises.access(full).then(() => true, () => false);

function friendly(e) {
  if (["EBUSY", "EPERM", "EACCES"].includes(e.code)) return "Windows wouldn't allow it. The file may be open in another program.";
  if (e.code === "EEXIST") return "Something with that name is already there.";
  if (e.code === "ENOENT") return "It's no longer there. Press Refresh.";
  return e.message || String(e);
}

// Copies a file in without ever replacing one: "notes.pdf" becomes "notes (1).pdf".
async function copyIn(dir, name, copy) {
  const ext = nodePath.extname(name), stem = ext ? name.slice(0, -ext.length) : name;
  for (let i = 0; i < 1000; i++) {
    const tryName = i ? `${stem} (${i})${ext}` : name;
    try { await copy(nodePath.join(dir, tryName)); return tryName; }
    catch (e) { if (e.code !== "EEXIST") throw e; }
  }
  throw new Error("Too many files with that name.");
}

// Can item n be moved into folder "target"?
const canMoveTo = (n, target) => !!target && target.folder && !target.note && target.path !== parentOf(n.path) &&
  target.path !== n.path && !target.path.startsWith(n.path + "/");

/* ---------- view ---------- */

const MOVE_MS = 280, RIPPLE_MS = 1300, GLOW_MS = 3200;
const calm = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

const NS = "http://www.w3.org/2000/svg";
function svg(tag, attrs, parent, text) {
  const el = document.createElementNS(NS, tag);
  for (const k in attrs) el.setAttribute(k, attrs[k]);
  if (text != null) el.textContent = text;
  if (parent) parent.appendChild(el);
  return el;
}
const shorten = (t) => (t.length > 40 ? t.slice(0, 26) + "…" + t.slice(-13) : t);

class FolderTreeView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.root = null;
    this.navigation = true;
    this.query = "";
    this.scope = new Scope(this.app.scope);
    this.scope.register(["Mod"], "f", () => { this.searchBox.focus(); this.searchBox.select(); return false; });
  }
  getViewType() { return VIEW_TYPE; }
  getDisplayText() { return "Folder tree map"; }
  getIcon() { return "folder-tree"; }
  get s() { return this.plugin.settings; }

  fx(key) { return this.s.fx && this.s[key]; }

  async onOpen() {
    this.ripples = new Map();
    this.closed = false;
    this.base = this.app.vault.adapter.getBasePath();
    this.contentEl.empty();
    this.contentEl.addClass("ftm");
    this.buildToolbar();
    const body = this.contentEl.createDiv("ftm-body");
    this.buildOptions(body);
    this.scroller = body.createDiv("ftm-scroll");
    this.header = this.scroller.createDiv("ftm-levels");
    this.svg = svg("svg", { class: "ftm-svg" }, this.scroller);
    this.buildMap(body);
    this.ctx = document.createElement("canvas").getContext("2d");

    this.registerDomEvent(this.scroller, "scroll", () => this.queueDraw());
    this.registerDomEvent(this.scroller, "wheel", (e) => {
      this.stopGlide();
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      this.zoomTo(this.s.zoom * (e.deltaY < 0 ? 1.1 : 1 / 1.1), e);
    }, { passive: false });
    this.registerPan();
    this.registerDomEvent(this.svg, "pointerover", (e) => {
      if (this.moving) return;
      const el = e.target.closest(".ftm-node"), line = e.target.closest(".ftm-linehit");
      this.setHover(el ? el.getAttribute("data-path") : null);
      this.setLit(line ? line.getAttribute("data-folder") : null);
    });
    this.registerDomEvent(this.svg, "pointerleave", () => { this.setHover(null); if (!this.moving) this.setLit(null); });
    this.registerFileActions();
    this.registerInterval(window.setInterval(() => this.redraw(), 60000));

    const observer = new ResizeObserver(() => { if (this.L) { this.applySize(); this.drawMapBase(); this.queueDraw(); } });
    observer.observe(this.scroller);
    this.register(() => observer.disconnect());

    for (const ev of ["create", "delete", "modify", "rename"]) this.registerEvent(this.app.vault.on(ev, () => this.queueScan()));
    this.watch();
    await this.rescan();
  }

  async onClose() {
    this.closed = true;
    this.stopGlide();
    this.endMove();
    window.clearTimeout(this.scanTimer);
    if (this.watcher) this.watcher.close();
  }

  watch() {
    try {
      this.watcher = fs.watch(this.base, { recursive: true }, (_, file) => {
        if (file) {
          const parts = String(file).split(/[\\/]/);
          const ignored = this.plugin.ignored();
          if (parts.some((p) => p.startsWith(".") || ignored.has(p.toLowerCase()))) return;
        }
        this.queueScan();
      });
      this.watcher.on("error", () => { this.watcher.close(); this.watcher = null; });
    } catch (e) {
      console.warn("Folder Tree Map: live watching unavailable, use Refresh", e);
    }
  }

  // Waits for a burst of writes to settle; big vaults that scan slowly are rescanned less often.
  queueScan() {
    if (this.scanTimer || this.closed) return;
    this.scanTimer = window.setTimeout(() => { this.scanTimer = null; this.rescan(); }, Math.max(500, 3 * (this.scanMs || 0)));
  }

  async rescan() {
    if (this.scanning) { this.queueScan(); return; }
    this.scanning = true;
    const t = Date.now();
    const before = this.root;
    try { this.root = await scan(this.base, this.plugin.ignored()); }
    finally { this.scanning = false; }
    this.scanMs = Date.now() - t;
    if (this.closed) return;
    if (before && this.fx("fxPulse")) this.ripple(changedFiles(before, this.root));
    this.redraw(!!before);
  }

  buildToolbar() {
    const bar = this.contentEl.createDiv("ftm-bar");
    const s = this.s;
    const change = (fn) => { fn(); this.plugin.save(); this.redraw(); };

    const find = bar.createDiv("ftm-find");
    this.searchBox = find.createEl("input", { type: "search", attr: { placeholder: "Search files and folders" } });
    this.found = find.createSpan("ftm-count");
    this.searchBox.oninput = () => {
      window.clearTimeout(this.searchTimer);
      this.searchTimer = window.setTimeout(() => this.setQuery(this.searchBox.value), 120);
    };
    this.searchBox.onkeydown = (e) => { if (e.key === "Escape") { e.stopPropagation(); this.setQuery(""); } };

    const mode = bar.createDiv("ftm-seg");
    const folders = mode.createEl("button", { text: "Folders only" });
    const all = mode.createEl("button", { text: "Everything" });
    const mark = this.markMode = () => { folders.toggleClass("is-on", !this.s.everything); all.toggleClass("is-on", this.s.everything); };
    folders.onclick = () => { change(() => (s.everything = false)); mark(); };
    all.onclick = () => { change(() => (s.everything = true)); mark(); };
    mark();

    const lvl = bar.createEl("label", { text: "Color by level", attr: { title: "Each folder on this level gets its own color. 1 is the root folder. 0 turns colors off." } });
    const num = lvl.createEl("input", { type: "number", cls: "ftm-level", attr: { min: "0", max: "99", step: "1" } });
    num.value = String(s.colorLevel);
    num.oninput = () => {
      const v = parseInt(num.value, 10);
      if (v >= 0) change(() => (s.colorLevel = v));
    };

    bar.createEl("button", { text: "Details", attr: { title: "Choose what is written next to each name" } }).onclick = () => this.togglePanel("details");

    const icon = (name, title, fn) => {
      const b = bar.createEl("button", { cls: "clickable-icon", attr: { "aria-label": title } });
      setIcon(b, name);
      b.onclick = fn;
    };
    icon("chevrons-up-down", "Expand all folders", () => change(() => { s.open = {}; walkFolders(this.root, (n) => { if (n.folders.length || n.files.length) s.open[n.path] = true; }); }));
    icon("chevrons-down-up", "Collapse to top level", () => change(() => { s.open = {}; walkFolders(this.root, (n) => { if (n.level === 2) s.open[n.path] = false; }); this.scroller.scrollTo(0, 0); }));
    icon("zoom-out", "Zoom out (Ctrl + scroll)", () => this.zoomTo(s.zoom / 1.2));
    icon("zoom-in", "Zoom in (Ctrl + scroll)", () => this.zoomTo(s.zoom * 1.2));
    icon("refresh-cw", "Refresh", () => this.rescan());
    icon("settings", "Options", () => this.togglePanel("options"));
    this.legend = bar.createDiv("ftm-legend");
  }

  /* ----- effects ----- */

  // Marks each changed file and every folder above it, so a change shows even inside a closed folder.
  // The ripple starts at the file and travels up towards the root.
  ripple(paths) {
    const now = performance.now();
    for (const [k, v] of this.ripples) if (now > v + 2 * RIPPLE_MS) this.ripples.delete(k);
    for (const p of paths) {
      const parts = p.split("/");
      for (let i = parts.length; i >= 0; i--) {
        const key = parts.slice(0, i).join("/"), start = now + (parts.length - i) * 160;
        if (!this.ripples.has(key) || this.ripples.get(key) + 2 * RIPPLE_MS < start) this.ripples.set(key, start);
      }
    }
  }

  // Slides rows from where they were (old) to where they now belong; closed-away rows fade out.
  startMove(old) {
    this.move = null;
    if (!old || !this.fx("fxMotion") || calm() || this.L.items.length + old.items.length > 40000) return;
    const was = new Map(old.items.map((i) => [i.node.path, i])), now = new Map(this.L.items.map((i) => [i.node.path, i]));
    const ghosts = old.items.filter((i) => !now.has(i.node.path));
    if (!ghosts.length && this.L.items.every((i) => was.has(i.node.path))) return;
    for (const it of this.L.items) {
      const o = was.get(it.node.path);
      if (o) { it.from = { x: o.px, y: o.py, o: o.po }; continue; }
      let a = it.parent;
      while (a && !was.has(a.node.path)) a = a.parent;
      it.from = { x: it.x, y: a ? was.get(a.node.path).py : it.y, o: 0 };
    }
    for (const g of ghosts) {
      let a = g.parent;
      while (a && !now.has(a.node.path)) a = a.parent;
      g.from = { x: g.px, y: g.py, o: g.po };
      g.y = a ? now.get(a.node.path).y : g.py;
      g.x = g.px;
    }
    this.move = { start: performance.now(), ghosts };
  }

  place() {
    const m = this.move;
    const t = m ? Math.min(1, (performance.now() - m.start) / MOVE_MS) : 1, e = 1 - Math.pow(1 - t, 3);
    const put = (it, end) => {
      const f = t < 1 && it.from;
      it.px = f ? f.x + (it.x - f.x) * e : it.x;
      it.py = f ? f.y + (it.y - f.y) * e : it.y;
      it.po = f ? f.o + (end - f.o) * e : end;
    };
    for (const it of this.L.items) put(it, 1);
    if (!m) return;
    for (const g of m.ghosts) put(g, 0);
    if (t < 1) this.queueDraw();
    else { this.move = null; for (const it of this.L.items) it.from = null; }
  }

  setHover(path) {
    if (path === this.hover) return;
    this.hover = path;
    this.drawHover();
  }

  drawHover() {
    if (!this.route) return;
    this.route.replaceChildren();
    this.svg.querySelectorAll(".is-route").forEach((el) => el.classList.remove("is-route"));
    if (this.hover == null || !this.fx("fxPath")) return;
    const route = new Set();
    for (let it = this.L.items.find((i) => i.node.path === this.hover); it; it = it.parent) {
      route.add(it.node.path);
      const p = it.parent;
      if (!p) break;
      const d = `M${p.px + p.w + 6} ${p.py}H${it.px - 24}V${it.py}H${it.px - it.r}`, style = `stroke:${it.color || "var(--text-muted)"}`;
      svg("path", { d, style, class: "ftm-route" }, this.route);
      svg("path", { d, class: "ftm-flow" }, this.route);
    }
    this.svg.querySelectorAll(".ftm-node").forEach((el) => { if (route.has(el.getAttribute("data-path"))) el.classList.add("is-route"); });
  }

  // Shape hugging a node's marker, used for glow and ripple.
  halo(parent, it, x, y, grow, attrs) {
    const badge = !it.node.folder && this.s.fileStyle === "badge";
    if (badge) return svg("rect", { x: x - 8 - grow, y: y - 8 - grow, width: 36 + 2 * grow, height: 16 + 2 * grow, rx: 3 + grow, ...attrs }, parent);
    return svg("circle", { cx: x, cy: y, r: it.r + grow, ...attrs }, parent);
  }

  buildOptions(body) {
    this.options = body.createDiv("ftm-options");
    this.options.style.display = "none";
    this.registerDomEvent(document, "pointerdown", (e) => {
      if (!e.target.closest(".ftm-options, .ftm-bar, .menu, .modal-container")) this.togglePanel(null);
    });
    this.registerDomEvent(this.contentEl, "keydown", (e) => { if (e.key === "Escape") this.togglePanel(null); });
  }

  // Opens the "options" or "details" panel; asking for the one already open closes it.
  togglePanel(kind) {
    this.panel = kind === this.panel ? null : kind;
    this.options.style.display = this.panel ? "" : "none";
    this.options.toggleClass("is-small", this.panel === "details");
    this.options.empty();
    if (this.panel === "options") buildSettings(this.options, this.plugin);
    if (this.panel === "details") buildDetails(this.options, this.plugin);
  }

  /* ----- following ----- */

  // Applies a change to folder n, then glides so n and its contents are in view (or, once closed, n and its parent).
  changeFolder(n, fn) {
    const el = this.scroller, left = el.scrollLeft, top = el.scrollTop;
    this.stopGlide();
    fn();
    this.plugin.save();
    // Keeps the page from snapping when closing something makes the tree smaller.
    if (this.s.follow) this.hold = { w: left + el.clientWidth, h: top + el.clientHeight - HEAD };
    this.redraw(true);
    if (!this.s.follow) return;
    el.scrollLeft = left; el.scrollTop = top;
    this.glide(this.targetFor(n));
  }

  targetFor(n) {
    const { items } = this.L, z = this.s.zoom, el = this.scroller;
    const it = items.find((x) => x.node.path === n.path);
    if (!it) return null;
    const kids = items.filter((x) => x.parent === it);
    const from = kids.length ? it : it.parent || it, shown = kids.length ? kids : [it];
    const x0 = this.colX[from.node.level] * z, kidX = this.colX[shown[0].node.level] * z;
    const x1 = Math.max(...shown.map((k) => this.colX[k.node.level] + k.w)) * z;
    const mapW = this.map.style.display === "none" ? 0 : this.mapW + 24;
    const w = Math.max(el.clientWidth - mapW, el.clientWidth / 2), h = el.clientHeight - HEAD;
    const y0 = (TOP + ROW / 2 + it.row * ROW) * z, tall = kids.length ? (it.lastChildRow - it.row) * ROW * z : 0;
    return {
      left: x1 - x0 <= w - 40 ? x0 - (w - (x1 - x0)) / 2 : kidX - 60 * z,
      top: tall <= h - 2 * ROW * z ? y0 - (h - tall) / 2 : y0 - ROW * z,
    };
  }

  glide(to) {
    const el = this.scroller, z = this.s.zoom;
    const done = () => { this.hold = null; this.applySize(); this.queueDraw(); };
    if (!to) return done();
    const size = this.naturalSize(), clamp = (v, max) => Math.max(0, Math.min(v, Math.max(0, max)));
    const x1 = clamp(to.left, size.w - el.clientWidth), y1 = clamp(to.top, size.h + HEAD - el.clientHeight);
    const x0 = el.scrollLeft, y0 = el.scrollTop, start = performance.now();
    const ms = calm() ? 0 : MOVE_MS;
    const step = (now) => {
      const t = ms ? Math.min(1, Math.max(0, now - start) / ms) : 1, e = 1 - Math.pow(1 - t, 3);
      el.scrollLeft = x0 + (x1 - x0) * e;
      el.scrollTop = y0 + (y1 - y0) * e;
      if (t < 1) this.gliding = requestAnimationFrame(step);
      else { this.gliding = 0; done(); }
    };
    this.gliding = requestAnimationFrame(step);
  }

  stopGlide() {
    if (!this.gliding) return;
    cancelAnimationFrame(this.gliding);
    this.gliding = 0;
    this.hold = null;
    this.applySize();
  }

  // Spare room right and below lets the last items be brought to the middle.
  naturalSize() {
    const el = this.scroller, w = this.W * this.s.zoom, h = this.H * this.s.zoom;
    return { w: w > el.clientWidth ? w + el.clientWidth / 2 : w, h: h > el.clientHeight - HEAD ? h + el.clientHeight / 2 : h };
  }

  applySize() {
    const n = this.naturalSize(), w = Math.max(n.w, this.hold ? this.hold.w : 0), h = Math.max(n.h, this.hold ? this.hold.h : 0);
    this.svg.setAttribute("width", w);
    this.svg.setAttribute("height", h);
    this.header.style.width = w + "px";
  }

  /* ----- mini map ----- */

  buildMap(body) {
    this.map = body.createEl("canvas", { cls: "ftm-map", attr: { "aria-label": "Mini map: click or drag to move" } });
    this.mapBase = document.createElement("canvas");
    let grab = null;
    const move = (e) => {
      const r = this.map.getBoundingClientRect(), z = this.s.zoom, el = this.scroller;
      el.scrollLeft = ((e.clientX - r.left - MAP_PAD - grab.x) / this.mapSx) * z;
      el.scrollTop = ((e.clientY - r.top - MAP_PAD - grab.y) / this.mapSy) * z;
    };
    this.registerDomEvent(this.map, "pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      this.stopGlide();
      const r = this.map.getBoundingClientRect(), v = this.mapView(), x = e.clientX - r.left - MAP_PAD, y = e.clientY - r.top - MAP_PAD;
      const inside = x >= v.x && x <= v.x + v.w && y >= v.y && y <= v.y + v.h;
      grab = inside ? { x: x - v.x, y: y - v.y } : { x: v.w / 2, y: v.h / 2 };
      this.map.setPointerCapture(e.pointerId);
      move(e);
    });
    this.registerDomEvent(this.map, "pointermove", (e) => { if (grab) move(e); });
    for (const ev of ["pointerup", "pointercancel"]) this.registerDomEvent(this.map, ev, () => (grab = null));
    this.registerDomEvent(this.map, "wheel", (e) => {
      e.preventDefault();
      this.stopGlide();
      this.scroller.scrollBy(e.deltaX, e.deltaY);
    }, { passive: false });
  }

  mapView() {
    const el = this.scroller, z = this.s.zoom;
    return { x: (el.scrollLeft / z) * this.mapSx, y: (el.scrollTop / z) * this.mapSy,
      w: (el.clientWidth / z) * this.mapSx, h: ((el.clientHeight - HEAD) / z) * this.mapSy };
  }

  // The tree is squashed to fit, so even a very long one stays readable as a shape.
  drawMapBase() {
    const el = this.scroller, z = this.s.zoom;
    const fits = this.W * z <= el.clientWidth && this.H * z <= el.clientHeight - HEAD;
    this.map.style.display = this.s.minimap && !fits ? "" : "none";
    if (!this.s.minimap || fits) return;
    this.mapSx = Math.min(0.2, 220 / this.W);
    this.mapSy = Math.min(0.2, Math.min(200, el.clientHeight * 0.4) / this.H);
    this.mapW = Math.max(60, this.W * this.mapSx);
    this.mapH = Math.max(40, this.H * this.mapSy);
    const dpr = window.devicePixelRatio || 1, css = getComputedStyle(this.contentEl);
    this.mapInk = css.getPropertyValue("--text-normal").trim() || "#888";
    const grey = css.getPropertyValue("--text-faint").trim() || "#888";
    for (const c of [this.map, this.mapBase]) { c.width = this.mapW * dpr; c.height = this.mapH * dpr; }
    this.map.style.width = this.mapW + "px";
    this.map.style.height = this.mapH + "px";
    const g = this.mapBase.getContext("2d");
    g.scale(dpr, dpr);
    const line = Math.max(1, Math.min(3, ROW * this.mapSy * 0.55));
    for (const it of this.L.items) {
      g.fillStyle = it.color || grey;
      g.globalAlpha = it.node.folder ? 0.95 : 0.5;
      g.fillRect(this.colX[it.node.level] * this.mapSx, (TOP + ROW / 2 + it.row * ROW) * this.mapSy - line / 2, Math.max(3, it.w * this.mapSx), line);
    }
  }

  drawMap() {
    if (this.map.style.display === "none") return;
    const g = this.map.getContext("2d"), dpr = window.devicePixelRatio || 1, v = this.mapView();
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, this.map.width, this.map.height);
    g.drawImage(this.mapBase, 0, 0);
    g.scale(dpr, dpr);
    const x = Math.max(0.75, v.x), y = Math.max(0.75, v.y);
    const w = Math.max(5, Math.min(v.x + v.w, this.mapW - 0.75) - x), h = Math.max(5, Math.min(v.y + v.h, this.mapH - 0.75) - y);
    g.fillStyle = g.strokeStyle = this.mapInk;
    g.globalAlpha = 0.12; g.fillRect(x, y, w, h);
    g.globalAlpha = 0.8; g.lineWidth = 1.5; g.strokeRect(x, y, w, h);
  }

  setQuery(q) {
    window.clearTimeout(this.searchTimer);
    if (this.searchBox.value !== q) this.searchBox.value = q;
    this.query = q;
    this.redraw();
    this.scroller.scrollTop = 0;
  }

  // Leaves search and scrolls to the item in the full tree.
  reveal(n) {
    const parts = n.path.split("/"), s = this.s;
    s.open[""] = true;
    for (let i = 1; i < parts.length; i++) s.open[parts.slice(0, i).join("/")] = true;
    if (!n.folder && !s.everything) { s.everything = true; this.markMode(); }
    this.plugin.save();
    this.flash = n.path;
    this.setQuery("");
    const it = this.L.items.find((x) => x.node.path === n.path);
    if (it) {
      this.scroller.scrollTop = (TOP + it.row * ROW) * s.zoom - this.scroller.clientHeight / 3;
      this.scroller.scrollLeft = this.colX[it.node.level] * s.zoom - this.scroller.clientWidth / 3;
    }
    this.draw();
    window.setTimeout(() => { if (this.flash === n.path) { this.flash = null; this.draw(); } }, 2500);
  }

  drawLegend() {
    const s = this.s;
    this.legend.empty();
    for (const [state, text] of [["fresh", `last ${s.freshHours}h`], ["recent", `last ${s.recentDays}d`], ["old", "older"], ["none", "empty"]]) {
      const item = this.legend.createSpan();
      const g = svg("svg", { width: 14, height: 14 }, item);
      this.dot(g, 7, 7, 5, state, "var(--text-muted)");
      item.appendText(text);
    }
  }

  fileMark(parent, x, y, state, color, name) {
    const attrs = { class: "ftm-dot ftm-" + state, style: `stroke:${color};` + (state === "fresh" ? `fill:${color}` : "") };
    if (this.s.fileStyle === "badge") {
      const ext = nodePath.extname(name).slice(1).toUpperCase();
      svg("rect", { x: x - 8, y: y - 8, width: 36, height: 16, rx: 3, ...attrs, class: attrs.class + " is-badge" }, parent);
      if (state === "recent") svg("rect", { x: x - 8, y: y - 8, width: 36, height: 16, rx: 3, style: `fill:${color}`, opacity: 0.35 }, parent);
      svg("text", { class: "ftm-ext" + (state === "fresh" ? " is-solid" : ""), x: x + 10, y: y + 3.2 }, parent, ext.length > 5 ? ext.slice(0, 4) + "…" : ext || "FILE");
      return;
    }
    svg("path", { d: `M${x - 6} ${y - 8}h7l5 5v11h-12z`, ...attrs, "stroke-linejoin": "round" }, parent);
    svg("path", { d: `M${x + 1} ${y - 8}v5h5`, style: `stroke:${state === "fresh" ? "var(--background-primary)" : color};fill:none`, "stroke-width": 1.5 }, parent);
    if (state === "recent") svg("rect", { x: x - 3, y: y + 1, width: 6, height: 4, style: `fill:${color}` }, parent);
  }

  folderIcon(parent, x, y, r, state, color) {
    const w = Math.min(r + 3, 11.5), h = w * 0.75;
    svg("path", { d: `M${x - w} ${y - h}h${w * 0.8}l${w * 0.25} ${h * 0.35}h${w * 0.95}v${h * 1.65}h${-2 * w}z`, "stroke-linejoin": "round",
      class: "ftm-dot ftm-" + state, style: `stroke:${color};` + (state === "fresh" ? `fill:${color}` : "") }, parent);
    if (state === "recent") svg("circle", { cx: x, cy: y + h * 0.2, r: w * 0.3, style: `fill:${color}` }, parent);
  }

  dot(parent, x, y, r, state, color) {
    const cls = "ftm-dot ftm-" + state;
    const shape = (rr, attrs) => svg("circle", { cx: x, cy: y, r: rr, ...attrs }, parent);
    shape(r, { class: cls, style: `stroke:${color};` + (state === "fresh" ? `fill:${color}` : "") });
    if (state === "recent") shape(r * 0.45, { style: `fill:${color}`, "pointer-events": "none" });
  }

  redraw(animate) {
    if (!this.root || !this.svg) return;
    const s = this.s, now = Date.now();
    if (s.colorLevel > 0 && assignColors(this.root, s.colorLevel, s.autoColors)) this.plugin.save();
    this.result = search(this.root, this.query);
    const L = layout(this.root, s, this.result);
    this.found.setText(this.result ? plural(this.result.hits.size, "match").replace("matchs", "matches") : "");

    const family = getComputedStyle(this.contentEl).fontFamily;
    const max = Math.max(1, ...this.root.folders.map((f) => (s.metric === "size" ? f.size : f.fileCount)));
    const widths = [];
    for (const it of L.items) {
      const n = it.node;
      const value = s.metric === "size" ? n.size : n.fileCount;
      it.r = n.folder ? 4 + 7 * Math.sqrt(Math.min(1, (value || 0) / max)) : 8;
      it.pad = !n.folder && s.fileStyle === "badge" ? 36 : 18;
      it.label = shorten(n.name);
      it.meta = describe(n, s, now);
      it.state = n.folder && !n.fileCount ? "none" : !n.folder && !n.size ? "none" : recency(n.latest, now, s);
      this.ctx.font = `600 13px ${family}`;
      it.nameW = this.ctx.measureText(it.label).width;
      this.ctx.font = `11px ${family}`;
      it.w = it.pad + (n.folder && hasInside(n) ? 19 : 0) + it.nameW + (it.meta ? 8 + this.ctx.measureText(it.meta).width : 0);
      widths[n.level] = Math.max(widths[n.level] || 0, it.w);
    }
    const colX = [0, LEFT];
    for (let l = 2; l <= widths.length; l++) colX[l] = colX[l - 1] + widths[l - 1] + GAP;
    const old = this.L;
    this.L = L; this.colX = colX;
    for (const it of L.items) { it.x = colX[it.node.level]; it.y = TOP + ROW / 2 + it.row * ROW; }
    this.startMove(animate ? old : null);
    this.W = colX[widths.length]; this.H = L.rows * ROW + TOP * 2;

    this.applySize();
    this.drawMapBase();
    this.header.empty();
    for (let l = 1; l < widths.length; l++) {
      const h = this.header.createSpan({ text: "Level " + l, cls: l === s.colorLevel ? "is-on" : "" });
      h.style.left = (colX[l] - 8) * s.zoom + "px";
    }
    this.drawLegend();
    this.draw();
  }

  queueDraw() {
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => { this.frame = 0; this.draw(); });
  }

  // Only what is on screen is drawn, so tens of thousands of files stay smooth.
  draw() {
    if (!this.L) return;
    this.drawMap();
    const z = this.s.zoom;
    const top = this.scroller.scrollTop / z - 3 * ROW, bottom = (this.scroller.scrollTop + this.scroller.clientHeight) / z + 3 * ROW;
    this.place();
    this.svg.replaceChildren();
    this.svg.classList.toggle("has-grid", this.fx("fxGrid"));
    this.svg.style.setProperty("--ftm-grid", ROW * z + "px");
    const g = svg("g", { transform: `scale(${z})` }, this.svg);
    const lines = svg("g", { class: "ftm-lines" }, g);
    this.lit = svg("g", { "pointer-events": "none" }, g);
    this.route = svg("g", { "pointer-events": "none" }, g);
    const hits = svg("g", {}, g);
    const hitArea = (folder, d) => svg("path", { d, class: "ftm-linehit", "data-folder": folder.path }, hits);
    const grey = "var(--text-faint)";

    const stub = (it) => svg("path", { d: `M${it.px - 24} ${it.py}H${it.px - it.r}`, style: `stroke:${it.color || grey}`, "stroke-opacity": it.po }, lines);
    for (const it of this.L.items) {
      const x = it.px, y = it.py;
      if (it.lastKid) {
        const spine = it.lastKid.px - 24, end = it.lastKid.py;
        if (end >= top && y <= bottom) {
          const attrs = { style: `stroke:${it.color || grey}`, "stroke-opacity": it.lastKid.po };
          svg("path", { d: `M${x + it.w + 6} ${y}H${spine}`, ...attrs }, lines);
          const down = end > y ? `M${spine} ${Math.max(y, top)}V${Math.min(end, bottom)}` : "";
          if (down) svg("path", { d: down, ...attrs }, lines);
          svg("title", {}, hitArea(it.node, `M${x + it.w + 6} ${y}H${spine + 10}${down}`), `Click to add to "${it.node.name}"`);
        }
      }
      if (y < top || y > bottom) continue;
      if (it.parent) { stub(it); hitArea(it.parent.node, `M${x - 24} ${y}H${x - it.r - 4}`); }
      this.drawNode(g, it, x, y, grey);
    }
    if (this.move) {
      const leaving = svg("g", { "pointer-events": "none" }, g);
      for (const it of this.move.ghosts) {
        if (it.py < top || it.py > bottom) continue;
        stub(it);
        this.drawNode(leaving, it, it.px, it.py, grey);
      }
    }
    this.drawHover();
    this.drawLit();
  }

  drawNode(g, it, x, y, grey) {
    const n = it.node;
    const el = svg("g", { class: "ftm-node" + (it.state === "fresh" ? " is-fresh" : "") + (n.folder ? "" : " is-file") + (this.result ? (this.result.hits.has(n) ? " is-hit" : " is-dim") : "") + (this.flash === n.path ? " is-flash" : ""), "data-path": n.path }, g);
    svg("title", {}, el, this.tooltip(n));
    svg("rect", { class: "ftm-hit", x: x - 12, y: y - ROW / 2 + 1, width: it.w + 16, height: ROW - 2, rx: 5 }, el);
    if (it.po < 1) el.setAttribute("opacity", it.po);
    const color = it.color || grey, now = performance.now();
    if (it.state === "fresh" && this.fx("fxGlow")) {
      // The delay ties every glow to one clock, so redrawing doesn't restart it.
      const style = `fill:${color};animation-delay:${-(now % GLOW_MS)}ms`;
      this.halo(el, it, x, y, 3, { class: "ftm-glow", style });
      this.halo(el, it, x, y, 6, { class: "ftm-glow", style });
    }
    const hit = this.ripples.get(n.path);
    if (hit != null && now < hit + 2 * RIPPLE_MS && this.fx("fxPulse")) {
      this.halo(el, it, x, y, 2, { class: "ftm-ripple", style: `stroke:${color};animation-delay:${hit - now}ms` });
    }
    if (!n.folder) this.fileMark(el, x, y, it.state, color, n.name);
    else if (this.s.fileStyle === "icons") this.folderIcon(el, x, y, it.r, it.state, color);
    else this.dot(el, x, y, it.r, it.state, color);
    let tx = x + it.pad;
    if (n.folder && hasInside(n)) {
      const open = this.result ? it.lastChildRow >= 0 : isOpen(n, this.s) && canOpen(n, this.s);
      const ax = tx + 4;
      svg("path", { class: "ftm-arrow" + (canOpen(n, this.s) ? "" : " is-off"), "data-open": open, "stroke-linejoin": "round",
        d: open ? `M${ax - 5} ${y - 2.5}h10l-5 6z` : `M${ax - 2.5} ${y - 5}v10l6-5z` }, el);
      tx += 19;
    }
    svg("text", { class: "ftm-name", x: tx, y: y + 4.5 }, el, it.label);
    svg("text", { class: "ftm-meta", x: tx + it.nameW + 8, y: y + 4 }, el, it.meta);
    el.addEventListener("click", () => (n.folder ? this.toggleOpen(n) : this.openFile(n)));
    el.addEventListener("contextmenu", (e) => this.menu(e, n));
  }

  tooltip(n) {
    const lines = [n.path || n.name];
    if (n.folder && !n.note) lines.push(`${plural(n.folders.length, "subfolder")}, ${plural(n.files.length, "file")} directly inside`, `${plural(n.fileCount, "file")} in total, ${bytes(n.size)}`);
    if (n.latest) lines.push("Last change: " + new Date(n.latest).toLocaleString());
    return lines.join("\n");
  }

  /* ----- adding, renaming, moving ----- */

  itemAt(path) { return path == null ? null : this.L.items.find((i) => i.node.path === path); }

  // Highlights one folder and its line: the one being pointed at, or the one an item would drop into.
  setLit(path) {
    if (path === this.litPath) return;
    this.litPath = path;
    this.drawLit();
  }

  drawLit() {
    if (!this.lit) return;
    this.lit.replaceChildren();
    const it = this.itemAt(this.litPath);
    if (!it) return;
    const style = `stroke:${this.moving ? "var(--interactive-accent)" : it.color || "var(--text-muted)"}`;
    svg("rect", { class: "ftm-litbox", x: it.px - 14, y: it.py - ROW / 2 + 1, width: it.w + 20, height: ROW - 2, rx: 6, style }, this.lit);
    if (it.lastKid) svg("path", { class: "ftm-litline", d: `M${it.px + it.w + 6} ${it.py}H${it.lastKid.px - 24}V${it.lastKid.py}h12`, style }, this.lit);
  }

  registerFileActions() {
    this.registerDomEvent(this.scroller, "click", (e) => {
      // The click that ends a move must not also open whatever is underneath.
      if (this.moving || performance.now() - (this.movedAt || -1e9) < 300) { e.stopPropagation(); e.preventDefault(); return; }
      const line = e.target.closest(".ftm-linehit");
      const it = line && this.itemAt(line.getAttribute("data-folder"));
      if (!it) return;
      const m = new Menu();
      m.addItem((i) => i.setTitle(`Add to "${it.node.name}"`).setDisabled(true));
      this.addItems(m, it.node);
      m.showAtMouseEvent(e);
    }, { capture: true });

    this.registerDomEvent(window, "pointermove", (e) => { if (this.moving) this.moveTo(e.clientX, e.clientY); });
    this.registerDomEvent(this.scroller, "pointerup", (e) => {
      if (!this.moving || e.button !== 0) return;
      this.moveTo(e.clientX, e.clientY);
      const target = this.itemAt(this.litPath), n = this.moving.n;
      if (!target) return;
      this.movedAt = performance.now();
      this.endMove();
      this.relocate(n, joinRel(target.node.path, n.name), `Moved "${n.name}" to "${target.node.name}"`);
    });
    this.registerDomEvent(window, "keydown", (e) => {
      if (this.moving && e.key === "Escape") { e.preventDefault(); e.stopPropagation(); this.endMove(); }
    }, { capture: true });
    this.registerDomEvent(this.scroller, "contextmenu", (e) => {
      if (this.moving) { e.preventDefault(); e.stopPropagation(); this.endMove(); }
    }, { capture: true });

    // Files dragged in from Windows File Explorer.
    const outside = (e) => e.dataTransfer && Array.from(e.dataTransfer.types).includes("Files");
    this.registerDomEvent(this.scroller, "dragover", (e) => {
      if (!outside(e)) return;
      e.preventDefault(); e.stopPropagation();
      const f = this.folderAt(e.clientX, e.clientY);
      e.dataTransfer.dropEffect = f && !f.note ? "copy" : "none";
      this.setLit(f && !f.note ? f.path : null);
    });
    this.registerDomEvent(this.scroller, "dragleave", (e) => { if (!this.scroller.contains(e.relatedTarget)) this.setLit(null); });
    this.registerDomEvent(this.scroller, "drop", (e) => {
      if (!outside(e)) return;
      e.preventDefault(); e.stopPropagation();
      const f = this.folderAt(e.clientX, e.clientY);
      this.setLit(null);
      if (f && !f.note) this.importFiles(f, Array.from(e.dataTransfer.files));
    });
  }

  // The folder under a screen position: its line, its row, or the row of a file inside it.
  folderAt(x, y) {
    const el = document.elementFromPoint(x, y);
    const hit = el && this.scroller.contains(el) && el.closest(".ftm-linehit, .ftm-node");
    if (!hit) return null;
    const it = this.itemAt(hit.getAttribute(hit.classList.contains("ftm-linehit") ? "data-folder" : "data-path"));
    if (!it) return null;
    return it.node.folder ? it.node : it.parent.node;
  }

  beginMove(n) {
    this.endMove();
    this.stopGlide();
    this.setHover(null);
    const chip = this.contentEl.createDiv("ftm-chip");
    chip.createDiv({ text: n.name, cls: "ftm-chip-name" });
    chip.createDiv({ text: "Drop on a folder or its line. Esc cancels." });
    chip.style.display = "none";
    this.contentEl.addClass("is-moving");
    this.moving = { n, chip, timer: window.setInterval(() => this.moveTick(), 16) };
  }

  endMove() {
    if (!this.moving) return;
    window.clearInterval(this.moving.timer);
    this.moving.chip.remove();
    this.moving = null;
    this.contentEl.toggleClass("is-moving", false);
    this.setLit(null);
  }

  moveTo(x, y) {
    const m = this.moving;
    Object.assign(m, { x, y });
    const box = this.contentEl.getBoundingClientRect();
    m.chip.style.display = "";
    m.chip.style.left = Math.min(x - box.left + 14, box.width - m.chip.offsetWidth - 8) + "px";
    m.chip.style.top = Math.min(y - box.top + 16, box.height - m.chip.offsetHeight - 8) + "px";
    const f = this.folderAt(x, y);
    this.setLit(canMoveTo(m.n, f) ? f.path : null);
    const over = f ? f.path : null;
    if (over !== m.over) { m.over = over; m.since = performance.now(); }
  }

  // Scrolls near the edges, and opens a closed folder after a short wait over it.
  moveTick() {
    const m = this.moving, el = this.scroller;
    if (!m || m.x == null) return;
    const b = el.getBoundingClientRect(), edge = 44;
    if (m.x > b.left && m.x < b.right && m.y > b.top && m.y < b.bottom) {
      const push = (v, lo, hi) => (v < lo + edge ? -(lo + edge - v) / 4 : v > hi - edge ? (v - hi + edge) / 4 : 0);
      const onMap = document.elementFromPoint(m.x, m.y) === this.map;
      const dx = onMap ? 0 : push(m.x, b.left, b.right), dy = onMap ? 0 : push(m.y, b.top + HEAD, b.bottom);
      if (dx || dy) { el.scrollBy(dx, dy); this.moveTo(m.x, m.y); }
    }
    const it = this.itemAt(m.over);
    if (it && !this.result && performance.now() - m.since > 700 && canOpen(it.node, this.s) && !isOpen(it.node, this.s) && it.node !== m.n) {
      this.s.open[it.node.path] = true;
      this.plugin.save();
      this.redraw(true);
    }
  }

  // Renames or moves n on disk. Refuses rather than overwrite.
  async relocate(n, to, message, isUndo) {
    const from = n.path;
    try {
      if (await exists(nodePath.join(this.base, to)) && to.toLowerCase() !== from.toLowerCase()) {
        throw new Error(`"${nodePath.basename(to)}" already exists there. Nothing was changed.`);
      }
      const file = this.app.vault.getAbstractFileByPath(from);
      // Obsidian's own rename also updates links in notes that point to the file.
      if (file) await this.app.fileManager.renameFile(file, to);
      else {
        await fs.promises.rename(nodePath.join(this.base, from), nodePath.join(this.base, to));
        this.plugin.remap(from, to);
      }
    } catch (e) {
      new Notice(friendly(e));
      return false;
    }
    await this.showResult(to, n.folder);
    const text = document.createElement("span");
    text.textContent = message + " ";
    if (!isUndo) {
      const undo = document.createElement("a");
      undo.textContent = "Undo";
      undo.onclick = () => this.relocate({ ...n, path: to }, from, "Undone.", true);
      text.appendChild(undo);
    }
    const note = document.createDocumentFragment();
    note.appendChild(text);
    new Notice(note, 10000);
    return true;
  }

  // Rescans, then opens the way to the new item and points it out.
  async showResult(path, isFolder) {
    while (this.scanning) await new Promise((r) => window.setTimeout(r, 30));
    for (let p = path; p; ) { p = parentOf(p); this.s.open[p] = true; }
    this.plugin.save();
    await this.rescan();
    if (this.closed) return;
    const seen = isFolder || this.s.everything ? path : parentOf(path);
    this.flash = seen;
    this.draw();
    if (this.s.follow && !this.result) { this.stopGlide(); this.glide(this.targetFor({ path: seen })); }
    window.setTimeout(() => { if (this.flash === seen) { this.flash = null; this.draw(); } }, 2500);
  }

  addItems(m, n) {
    m.addItem((i) => i.setTitle("New file…").setIcon("file-plus").onClick(() => this.create(n, false)));
    m.addItem((i) => i.setTitle("New folder…").setIcon("folder-plus").onClick(() => this.create(n, true)));
    m.addItem((i) => i.setTitle("Add existing files…").setIcon("import").onClick(() => {
      const pick = document.createElement("input");
      pick.type = "file";
      pick.multiple = true;
      pick.onchange = () => this.importFiles(n, Array.from(pick.files));
      this.lastPicker = pick;
      pick.click();
    }));
  }

  create(folder, isFolder) {
    new NameModal(this.app, {
      title: `New ${isFolder ? "folder" : "file"} in "${folder.name}"`,
      value: "",
      note: isFolder ? "" : "Makes a blank text file. With no ending, it becomes a note (.md).",
      button: "Create",
      submit: async (name) => {
        if (!isFolder && !nodePath.extname(name)) name += ".md";
        const ext = nodePath.extname(name).slice(1).toLowerCase();
        if (!isFolder && NEEDS_APP.has(ext)) return `A blank .${ext} file won't open. Create it in its own program, or use "Add existing files".`;
        const rel = joinRel(folder.path, name), full = nodePath.join(this.base, rel);
        try {
          if (isFolder) await fs.promises.mkdir(full);
          else await fs.promises.writeFile(full, "", { flag: "wx" }); // wx = fail if it exists
        } catch (e) { return friendly(e); }
        this.showResult(rel, isFolder);
        return "";
      },
    }).open();
  }

  rename(n) {
    const ext = n.folder ? "" : nodePath.extname(n.name);
    new NameModal(this.app, {
      title: `Rename "${n.name}"`,
      value: n.name,
      select: n.name.length - ext.length,
      note: ext ? `Keep ${ext} at the end so it still opens in the right program.` : "",
      button: "Rename",
      submit: async (name) => {
        if (name === n.name) return "";
        const to = joinRel(parentOf(n.path), name);
        if (to.toLowerCase() !== n.path.toLowerCase() && await exists(nodePath.join(this.base, to))) return "Something with that name is already there.";
        this.relocate(n, to, `Renamed to "${name}".`);
        return "";
      },
    }).open();
  }

  // Copies files in; the originals stay where they are.
  async importFiles(folder, files) {
    if (!files.length) return;
    const { webUtils } = require("electron"), dir = nodePath.join(this.base, folder.path);
    let last = "", done = 0;
    const failed = [];
    for (const f of files) {
      const source = webUtils && webUtils.getPathForFile ? webUtils.getPathForFile(f) : f.path;
      try {
        last = await copyIn(dir, f.name, async (to) => (source
          ? fs.promises.copyFile(source, to, 1) // 1 = COPYFILE_EXCL, fail if it exists
          : fs.promises.writeFile(to, new Uint8Array(await f.arrayBuffer()), { flag: "wx" })));
        done++;
      } catch (e) { failed.push(f.name); }
    }
    if (done) {
      new Notice(`Copied ${plural(done, "file")} into "${folder.name}".`);
      await this.showResult(joinRel(folder.path, last), false);
    }
    if (failed.length) new Notice(`Couldn't copy: ${failed.join(", ")}. Folders can't be added this way.`, 10000);
  }

  toggleOpen(n) {
    const s = this.s;
    if (this.result) return this.reveal(n);
    if (!hasInside(n)) return;
    if (!canOpen(n, s)) { new Notice("This folder only has files in it. Switch to Everything to see them."); return; }
    this.changeFolder(n, () => (s.open[n.path] = !isOpen(n, s)));
  }

  full(n) { return nodePath.join(this.base, n.path); }

  async openFile(n) {
    const ext = nodePath.extname(n.name).slice(1).toLowerCase();
    const file = this.app.vault.getAbstractFileByPath(n.path);
    const reg = this.app.viewRegistry;
    const { shell } = require("electron");
    if (file && reg && reg.isExtensionRegistered && reg.isExtensionRegistered(ext)) {
      await this.app.workspace.getLeaf("tab").openFile(file);
    } else if (SAFE_OPEN.has(ext)) {
      const err = await shell.openPath(this.full(n));
      if (err) new Notice(err);
    } else shell.showItemInFolder(this.full(n));
  }

  menu(e, n) {
    e.preventDefault();
    const s = this.s, m = new Menu();
    if (this.result) m.addItem((i) => i.setTitle("Show in full tree").setIcon("locate").onClick(() => this.reveal(n)));
    if (n.folder && !n.note) this.addItems(m, n);
    if (n.level > 1) {
      m.addItem((i) => i.setTitle("Rename…").setIcon("pencil").onClick(() => this.rename(n)));
      m.addItem((i) => i.setTitle("Move").setIcon("move").onClick(() => this.beginMove(n)));
    }
    if (n.folder) {
      m.addItem((i) => i.setTitle("Choose color…").setIcon("palette").onClick(() => {
        const it = this.L.items.find((x) => x.node.path === n.path);
        const now = it && it.color && it.color.startsWith("#") ? it.color : PALETTE[0];
        new ColorModal(this.app, n.name, now, (c) => { s.customColors[n.path] = c; this.plugin.save(); this.redraw(); }).open();
      }));
      if (s.customColors[n.path]) m.addItem((i) => i.setTitle("Reset color").setIcon("rotate-ccw").onClick(() => { delete s.customColors[n.path]; this.plugin.save(); this.redraw(); }));
    }
    m.addItem((i) => i.setTitle("Show in system explorer").setIcon("folder-open").onClick(() => require("electron").shell.showItemInFolder(this.full(n))));
    m.addItem((i) => i.setTitle("Copy full path").setIcon("copy").onClick(() => navigator.clipboard.writeText(this.full(n))));
    m.showAtMouseEvent(e);
  }

  zoomTo(z, e) {
    const old = this.s.zoom, el = this.scroller, r = el.getBoundingClientRect();
    this.stopGlide();
    z = Math.min(2.5, Math.max(0.3, z));
    const px = e ? e.clientX - r.left : 0, py = e ? e.clientY - r.top : 0;
    const x = (el.scrollLeft + px) / old, y = (el.scrollTop + py - HEAD) / old;
    this.s.zoom = z;
    this.plugin.save();
    this.redraw();
    el.scrollLeft = x * z - px;
    el.scrollTop = y * z - py + HEAD;
  }

  registerPan() {
    let from = null;
    this.registerDomEvent(this.scroller, "pointerdown", (e) => {
      if (e.button !== 0 || this.moving || e.target.closest(".ftm-node, .ftm-linehit") || e.offsetX > this.scroller.clientWidth && e.target === this.scroller) return;
      this.stopGlide();
      from = { x: e.clientX + this.scroller.scrollLeft, y: e.clientY + this.scroller.scrollTop };
    });
    this.registerDomEvent(window, "pointermove", (e) => {
      if (!from) return;
      this.scroller.scrollLeft = from.x - e.clientX;
      this.scroller.scrollTop = from.y - e.clientY;
    });
    this.registerDomEvent(window, "pointerup", () => (from = null));
  }
}

class ColorModal extends Modal {
  constructor(app, name, color, done) { super(app); Object.assign(this, { name, color, done }); }
  onOpen() {
    this.titleEl.setText(`Color for "${this.name}"`);
    new Setting(this.contentEl).setName("Color").setDesc("Also applies to everything inside this folder.")
      .addColorPicker((c) => c.setValue(this.color).onChange((v) => (this.color = v)));
    new Setting(this.contentEl).addButton((b) => b.setButtonText("Apply").setCta().onClick(() => { this.done(this.color); this.close(); }));
  }
  onClose() { this.contentEl.empty(); }
}

class NameModal extends Modal {
  constructor(app, opts) { super(app); this.opts = opts; }
  onOpen() {
    const o = this.opts;
    this.titleEl.setText(o.title);
    const input = this.contentEl.createEl("input", { type: "text", cls: "ftm-name-input" });
    input.value = o.value;
    if (o.note) this.contentEl.createDiv({ text: o.note, cls: "ftm-note" });
    const error = this.contentEl.createDiv("ftm-error");
    const go = async () => {
      if (this.busy) return;
      this.busy = true;
      const name = input.value.trim();
      const problem = nameProblem(name) || (await o.submit(name));
      this.busy = false;
      if (problem) { error.setText(problem); input.focus(); } else this.close();
    };
    input.onkeydown = (e) => { if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); go(); } };
    this.contentEl.createDiv("modal-button-container").createEl("button", { text: o.button, cls: "mod-cta" }).onclick = go;
    window.setTimeout(() => { input.focus(); input.setSelectionRange(0, o.select == null ? o.value.length : o.select); }, 0);
  }
  onClose() { this.contentEl.empty(); }
}

/* ---------- plugin ---------- */

class FolderTreeMap extends Plugin {
  async onload() {
    const saved = (await this.loadData()) || {};
    if (saved.files) { // from 1.3 and older, where files were opened separately
      saved.everything = true;
      if (saved.metric === "size") saved.details = { files: false, size: true };
      delete saved.files;
    }
    this.settings = Object.assign(structuredClone(DEFAULTS), saved);
    this.settings.details = Object.assign({}, DEFAULTS.details, saved.details);
    this.save = debounce(() => this.saveData(this.settings), 500, true);
    this.registerView(VIEW_TYPE, (leaf) => new FolderTreeView(leaf, this));
    this.addRibbonIcon("folder-tree", "Open folder tree map", () => this.show());
    this.addCommand({ id: "open", name: "Open", callback: () => this.show() });
    this.addSettingTab(new Tab(this.app, this));
    this.registerEvent(this.app.vault.on("rename", (file, old) => this.remap(old, file.path)));
  }
  remap(from, to) {
    for (const k of ["autoColors", "customColors", "open"]) renamePaths(this.settings[k], from, to);
    this.save();
  }
  onunload() { this.saveData(this.settings); }
  ignored() { return new Set(this.settings.ignore.split(",").map((x) => x.trim().toLowerCase()).filter(Boolean)); }
  views() { return this.app.workspace.getLeavesOfType(VIEW_TYPE).map((l) => l.view).filter((v) => v instanceof FolderTreeView); }
  async show() {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(VIEW_TYPE)[0];
    if (!leaf) { leaf = workspace.getLeaf("tab"); await leaf.setViewState({ type: VIEW_TYPE, active: true }); }
    workspace.revealLeaf(leaf);
  }
}

// Used by both the gear menu on the map and Obsidian's settings page.
function buildSettings(el, plugin) {
  el.empty();
  const s = plugin.settings;
  const apply = (key, v) => { s[key] = v; plugin.save(); plugin.views().forEach((x) => x.redraw()); };
  const row = (name, desc) => { const r = new Setting(el).setName(name); if (desc) r.setDesc(desc); return r; };
  const toggle = (key, name, desc) => row(name, desc).addToggle((t) => t.setValue(s[key]).onChange((v) => apply(key, v)));
  const choice = (key, name, options, desc) => row(name, desc).addDropdown((d) => d.addOptions(options).setValue(s[key]).onChange((v) => apply(key, v)));
  const number = (key, name, desc) => row(name, desc).addText((t) => t.setValue(String(s[key])).onChange((v) => { if (Number(v) > 0) apply(key, Number(v)); }));

  toggle("follow", "Follow what I open", "Moves the view to a folder when you open it, and back when you close it.");
  toggle("minimap", "Mini map", "Shown top right when the tree doesn't fit on screen.");
  row("Visual effects", "Turns all effects on or off.").addToggle((t) => t.setValue(s.fx).onChange((v) => { apply("fx", v); buildSettings(el, plugin); }));
  if (s.fx) {
    const from = el.children.length;
    toggle("fxMotion", "Sliding rows", "Folders unfold and fold up.");
    toggle("fxPulse", "Change ripple", "A ripple where a file was just added or changed.");
    toggle("fxPath", "Path highlight", "Lights up the route to the root under your mouse.");
    toggle("fxGlow", "Glow", "On items changed recently enough to have a filled dot.");
    toggle("fxGrid", "Dotted background");
    for (const c of Array.from(el.children).slice(from)) c.classList.add("ftm-sub");
  }
  choice("fileStyle", "File look", { badge: "Type badges", page: "Page icons", icons: "Folder + page icons" });
  choice("metric", "Dot size shows", { files: "File count", size: "Storage size" });
  number("freshHours", "Filled dot", "Changed within this many hours.");
  number("recentDays", "Half-filled dot", "Changed within this many days.");
  row("Folders to skip", "Names, separated by commas. Shown on the map, but their contents aren't counted.")
    .addText((t) => t.setValue(s.ignore).onChange((v) => { s.ignore = v; plugin.save(); plugin.views().forEach((x) => x.queueScan()); }));
  row("Reset all colors", "Clears the colors you chose.")
    .addButton((b) => b.setButtonText("Reset").onClick(() => { s.autoColors = {}; s.customColors = {}; apply("colorLevel", s.colorLevel); }));
}

function buildDetails(el, plugin) {
  const d = plugin.settings.details;
  const group = (title, options) => {
    el.createDiv({ cls: "ftm-group", text: title });
    for (const [key, name] of options) {
      const label = el.createEl("label", { cls: "ftm-tick" });
      const box = label.createEl("input", { type: "checkbox" });
      box.checked = d[key];
      box.onchange = () => { d[key] = box.checked; plugin.save(); plugin.views().forEach((x) => x.redraw()); };
      label.appendText(name);
    }
  };
  group("Folders", [["dirs", "Number of subfolders"], ["files", "Number of files"], ["size", "Storage size"], ["age", "Last changed"]]);
  group("Files", [["fileSize", "File size"], ["fileAge", "Last changed"]]);
  group("Both", [["empty", "\"Empty\" label"]]);
}

class Tab extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }
  display() {
    buildSettings(this.containerEl, this.plugin);
    new Setting(this.containerEl).setName("Details shown next to names").setHeading();
    buildDetails(this.containerEl, this.plugin);
  }
}

module.exports = FolderTreeMap;
module.exports.logic = { nameProblem, canMoveTo, copyIn, changedFiles, search, scan, assignColors, layout, recency, ago, bytes, describe, renamePaths, paletteColor };
