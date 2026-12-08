Error.stackTraceLimit = 80;
import { enableTouch, setTouchMode, syncAdsState } from "./touch.js";
import { Host, Guest, describePath, randomRoomCode, attachSignalHost, attachSignalGuest } from "./rtc.js";
import init, {
  mount_shard,
  mount_named_shard,
  unmount_shard,
  run,
  run_map,
  net_open,
  net_close,
  net_message,
  net_tick,
  net_host,
  net_update_lobby,
  net_join_first,
  net_start,
  net_leave,
  net_status,
  want_pointer_lock,
  is_ads_active,
  audio_tick,
  set_shadows,
  audio_pull,
  persist_dump,
  persist_load,
} from "./pkg/iw4l_web.js";

const GAME_DIR = "Call of Duty Modern Warfare 2";
const $ = (id) => document.getElementById(id);
const logEl = $("log");

function log(text, cls) {
  const line = document.createElement("div");
  if (cls) line.className = cls;
  line.textContent = text;
  logEl.appendChild(line);
  logEl.scrollTop = logEl.scrollHeight;
  console.log(text);
}

// The engine writes through console.log; surface errors in the page as well.
window.addEventListener("error", (e) => log("error: " + e.message, "err"));
window.addEventListener("unhandledrejection", (e) => log("error: " + e.reason, "err"));

if (!navigator.gpu) {
  $("gpu-warn").hidden = false;
  log("WebGPU is unavailable in this browser.", "err");
}

const params = new URLSearchParams(location.search);
const packUrl = params.get("pack"); // e.g. ?pack=/packout/mw2.iw4pk
let source = null; // { slice(start, end) -> Promise<Uint8Array>, size }
let tocParts = [];
let mountedCommon = false;
let mountedMap = null;
let inMatchNow = false;
let gameStarted = false;

function fileSource(file) {
  return {
    kind: "file",
    size: file.size,
    slice: async (a, b) => new Uint8Array(await file.slice(a, b).arrayBuffer()),
  };
}

const RANGE_CHUNK_BYTES = 8 * 1024 * 1024; // 8 MB chunks for resilient mobile downloads

async function fetchRangeChunk(url, start, end, onDelta) {
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, { headers: { Range: `bytes=${start}-${end - 1}` } });
      if (res.status !== 206) throw new Error("range fetch failed: HTTP " + res.status);
      const expected = end - start;
      if (!onDelta || !res.body) {
        const buf = new Uint8Array(await res.arrayBuffer());
        if (onDelta) onDelta(buf.length);
        return buf;
      }
      const reader = res.body.getReader();
      const out = new Uint8Array(expected);
      let at = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        out.set(value, at);
        at += value.length;
        onDelta(value.length);
      }
      return out;
    } catch (e) {
      lastErr = e;
      if (attempt < 2) await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
    }
  }
  throw lastErr;
}

async function urlSource(url) {
  const head = await fetch(url, { headers: { Range: "bytes=0-0" } });
  if (!head.ok && head.status !== 206) throw new Error("HTTP " + head.status);
  const size = Number((head.headers.get("Content-Range") || "").split("/")[1]);
  if (!size) throw new Error("server does not support HTTP Range requests");
  return {
    kind: "url",
    url,
    size,
    slice: async (a, b, onProgress) => {
      const total = b - a;
      if (total <= RANGE_CHUNK_BYTES) {
        let done = 0;
        return await fetchRangeChunk(url, a, b, onProgress ? (d) => { done += d; onProgress(done, total); } : null);
      }
      const out = new Uint8Array(total);
      let done = 0;
      for (let off = a; off < b; off += RANGE_CHUNK_BYTES) {
        const end = Math.min(off + RANGE_CHUNK_BYTES, b);
        const chunk = await fetchRangeChunk(url, off, end, onProgress ? (d) => { done += d; onProgress(done, total); } : null);
        out.set(chunk, off - a);
      }
      return out;
    },
  };
}

// OPFS cache for downloaded shards so players only download each shard once.
async function cacheDir() {
  if (!navigator.storage?.getDirectory) return null;
  try {
    const root = await navigator.storage.getDirectory();
    return await root.getDirectoryHandle("iw4l-pack-cache", { create: true });
  } catch {
    return null;
  }
}

async function readCachedShard(key, expectedLen) {
  const dir = await cacheDir();
  if (!dir) return null;
  try {
    const fh = await dir.getFileHandle(key);
    const file = await fh.getFile();
    if (file.size !== expectedLen) return null;
    return new Uint8Array(await file.arrayBuffer());
  } catch {
    return null;
  }
}

async function writeCachedShard(key, bytes) {
  const dir = await cacheDir();
  if (!dir) return;
  try {
    const fh = await dir.getFileHandle(key, { create: true });
    const w = await fh.createWritable();
    await w.write(bytes);
    await w.close();
    refreshCacheInfo();
  } catch {
    // Quota exceeded or unsupported — continue without failing.
  }
}

async function refreshCacheInfo() {
  const dir = await cacheDir();
  if (!dir || !dir.entries) return;
  let names = [], total = 0;
  try {
    for await (const [name, handle] of dir.entries()) {
      if (handle.kind !== "file" || !name.endsWith(".shard")) continue;
      const f = await handle.getFile();
      names.push(name.split("-")[0]);
      total += f.size;
    }
  } catch {
    return;
  }
  const row = $("cache-row");
  if (!names.length) {
    row.hidden = true;
    return;
  }
  row.hidden = false;
  $("cache-info").textContent = `Cached in browser: ${names.join(", ")} (${Math.round(total / 1e6)} MB)`;
}

$("clear-cache").addEventListener("click", async () => {
  const dir = await cacheDir();
  if (!dir || !dir.entries) return;
  try {
    for await (const [name] of dir.entries()) {
      await dir.removeEntry(name).catch(() => {});
    }
    log("browser shard cache cleared");
    refreshCacheInfo();
  } catch (e) {
    log("could not clear cache: " + e.message, "err");
  }
});
refreshCacheInfo();

// The game file is shard bytes back to back, then a JSON table, its length and a magic.
async function readToc(src) {
  const tail = await src.slice(src.size - 16, src.size);
  if (new TextDecoder().decode(tail.subarray(8)) !== "IW4BNDL1") throw new Error("not an IW4L game file");
  const tocLen = Number(new DataView(tail.buffer, tail.byteOffset).getBigUint64(0, true));
  const json = await src.slice(src.size - 16 - tocLen, src.size - 16);
  return JSON.parse(new TextDecoder().decode(json)).parts;
}

// ---- Game file: pick, drop or resume, then list the maps it holds ----
const MAP_NAMES = {
  mp_afghan: "Afghan",
  mp_boneyard: "Scrapyard",
  mp_brecourt: "Wasteland",
  mp_checkpoint: "Karachi",
  mp_derail: "Derail",
  mp_estate: "Estate",
  mp_favela: "Favela",
  mp_highrise: "Highrise",
  mp_invasion: "Invasion",
  mp_nightshift: "Skidrow",
  mp_quarry: "Quarry",
  mp_rundown: "Rundown",
  mp_rust: "Rust",
  mp_subbase: "Sub Base",
  mp_terminal: "Terminal",
  mp_underpass: "Underpass",
};
const MODE_NAMES = {
  war: "Team Deathmatch",
  dm: "Free-for-All",
  dom: "Domination",
  sd: "Search & Destroy",
  sab: "Sabotage",
  koth: "Headquarters",
  dd: "Demolition",
  ctf: "Capture the Flag",
};

const picked = (text, cls) => {
  $("picked").textContent = text;
  const pill = $("picked-pill");
  if (pill) pill.className = "status-pill" + (cls ? " " + cls : "");
};

function selectMap(mapName) {
  $("map").value = mapName;
  $("mp-map").value = mapName;
  localStorage.setItem("iw4l.map", mapName);
  for (const btn of $("map-grid").querySelectorAll(".map-tile")) {
    const active = btn.dataset.map === mapName;
    btn.classList.toggle("selected", active);
    btn.setAttribute("aria-checked", active ? "true" : "false");
  }
}

function populateMapSelects(maps, preferred, parts = []) {
  const chosen = maps.includes(preferred) ? preferred : maps[0];
  for (const sel of [$("map"), $("mp-map")]) {
    sel.replaceChildren(...maps.map((m) => new Option(MAP_NAMES[m] || m, m)));
    sel.value = chosen;
  }
  const grid = $("map-grid");
  grid.replaceChildren();
  for (const m of maps) {
    const part = parts.find((p) => p.name === m);
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "map-tile" + (m === chosen ? " selected" : "");
    btn.dataset.map = m;
    btn.setAttribute("role", "radio");
    btn.setAttribute("aria-checked", m === chosen ? "true" : "false");
    btn.textContent = MAP_NAMES[m] || m;
    const sub = document.createElement("small");
    sub.textContent = part ? `${Math.round(part.len / 1e6)} MB` : m;
    btn.appendChild(sub);
    btn.addEventListener("click", () => selectMap(m));
    grid.appendChild(btn);
  }
}
populateMapSelects(["mp_rust", "mp_boneyard", "mp_terminal", "mp_favela"], localStorage.getItem("iw4l.map") || "mp_rust");

async function useSource(src, label) {
  $("start").disabled = true;
  source = null;
  tocParts = [];
  let parts;
  try {
    parts = await readToc(src);
  } catch (e) {
    picked(label + ": " + (e.message.startsWith("not an IW4L") ? "this is not an IW4L game file (.iw4pk)" : e.message), "bad");
    return false;
  }
  const maps = parts.map((p) => p.name).filter((n) => n.startsWith("mp_"));
  if (!parts.some((p) => p.name === "common") || !maps.length) {
    picked(label + ": the file has no playable map", "bad");
    return false;
  }
  const want = params.get("map") || localStorage.getItem("iw4l.map") || $("map").value;
  populateMapSelects(maps, want, parts);
  source = src;
  tocParts = parts;
  picked(
    label + " — " + maps.length + (maps.length === 1 ? " map" : " maps") + ", " +
    (src.size >= 1e9 ? (src.size / 1e9).toFixed(2) + " GB" : Math.round(src.size / 1e6) + " MB"),
    "ok"
  );
  $("resume").hidden = true;
  $("source-box").open = false;
  $("start").disabled = !navigator.gpu;
  return true;
}

$("map").addEventListener("change", () => {
  localStorage.setItem("iw4l.map", $("map").value);
  $("mp-map").value = $("map").value;
});
$("mp-map").addEventListener("change", () => {
  localStorage.setItem("iw4l.map", $("mp-map").value);
  $("map").value = $("mp-map").value;
});
if (localStorage.getItem("iw4l.mode") && $("mp-mode").querySelector(`option[value="${localStorage.getItem("iw4l.mode")}"]`)) {
  $("mp-mode").value = localStorage.getItem("iw4l.mode");
}
$("mp-mode").addEventListener("change", () => localStorage.setItem("iw4l.mode", $("mp-mode").value));

async function mountPart(name, barBase = 0, barSpan = 1) {
  const part = tocParts.find((p) => p.name === name);
  if (!part) throw new Error("game file has no part " + name);
  const mb = Math.round(part.len / 1e6);
  const cacheKey = `${name}-${part.len}.shard`;
  let bytes = null;
  if (source.kind === "url") {
    bytes = await readCachedShard(cacheKey, part.len);
    if (bytes) {
      log(`loaded ${name} (${mb} MB) from browser cache`, "ok");
      $("bar").value = barBase + barSpan;
    }
  }
  if (!bytes) {
    log(`${source.kind === "url" ? "downloading" : "reading"} ${name} (${mb} MB)…`);
    let lastPct = -1;
    bytes = await source.slice(part.offset, part.offset + part.len, (done, total) => {
      const frac = done / total;
      $("bar").value = barBase + barSpan * frac;
      const pct = Math.floor(frac * 10) * 10;
      if (pct > lastPct && pct > 0 && pct < 100) {
        lastPct = pct;
        log(`downloading ${name}: ${Math.round(done / 1e6)} / ${mb} MB (${pct}%)`);
      }
    });
    if (source.kind === "url") {
      writeCachedShard(cacheKey, bytes);
    }
  }
  log(`mounting ${name}…`);
  const count = typeof mount_named_shard === "function"
    ? mount_named_shard(GAME_DIR, name, bytes)
    : mount_shard(GAME_DIR, bytes);
  log(`${name}: ${count} files`, "ok");
}

async function ensureMapMounted(mapName, barBase = 0, barSpan = 1) {
  if (!mapName || !source) return;
  if (mountedMap === mapName) return;
  if (!tocParts.some((p) => p.name === mapName)) {
    throw new Error(`your game file does not contain map ${mapName}`);
  }
  if (mountedMap && mountedMap !== mapName && !inMatchNow && typeof unmount_shard === "function") {
    log(`releasing previous map shard (${mountedMap})…`);
    unmount_shard(mountedMap);
    mountedMap = null;
  }
  await mountPart(mapName, barBase, barSpan);
  mountedMap = mapName;
}

// The browser can keep a handle to the file (not a copy), so the next visit is one click.
const HANDLE_DB = "iw4l-gamefile";
function handleStore(mode, fn) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(HANDLE_DB, 1);
    open.onupgradeneeded = () => open.result.createObjectStore("h");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const req = fn(open.result.transaction("h", mode).objectStore("h"));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    };
  });
}
const rememberHandle = (handle) => handleStore("readwrite", (st) => st.put(handle, "last")).catch(() => {});

async function openHandle(handle, remember = true) {
  const file = await handle.getFile();
  const ok = await useSource(fileSource(file), file.name);
  if (ok && remember) rememberHandle(handle);
  return ok;
}

async function tryResume() {
  if (!window.showOpenFilePicker || packUrl) return;
  const handle = await handleStore("readonly", (st) => st.get("last")).catch(() => null);
  if (!handle) return;
  const label = $("resume");
  label.textContent = "Continue with " + handle.name;
  try {
    if ((await handle.queryPermission({ mode: "read" })) === "granted") {
      if (await openHandle(handle, false)) return;
    }
  } catch { /* file moved or deleted */ }
  label.hidden = false;
  label.onclick = async () => {
    try {
      if ((await handle.requestPermission({ mode: "read" })) !== "granted") return;
      if (!(await openHandle(handle, false))) label.hidden = true;
    } catch {
      picked(handle.name + ": cannot be opened any more; choose it again", "bad");
      label.hidden = true;
    }
  };
}

$("packs").addEventListener("change", (e) => {
  const file = e.target.files[0];
  if (file) useSource(fileSource(file), file.name);
});
$("choose").addEventListener("click", async (e) => {
  if (!window.showOpenFilePicker) return; // plain file input
  e.preventDefault();
  try {
    const [handle] = await window.showOpenFilePicker({ types: [{ description: "IW4L game file", accept: { "application/octet-stream": [".iw4pk"] } }] });
    await openHandle(handle);
  } catch (err) {
    if (err.name !== "AbortError") picked(String(err), "bad");
  }
});

let dragDepth = 0;
addEventListener("dragenter", (e) => { e.preventDefault(); dragDepth++; document.body.classList.add("dragging"); });
addEventListener("dragleave", () => { if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove("dragging"); } });
addEventListener("dragover", (e) => e.preventDefault());
addEventListener("drop", async (e) => {
  e.preventDefault();
  dragDepth = 0;
  document.body.classList.remove("dragging");
  const item = e.dataTransfer.items && e.dataTransfer.items[0];
  try {
    const handle = item && item.getAsFileSystemHandle ? await item.getAsFileSystemHandle() : null;
    if (handle && handle.kind === "file") { await openHandle(handle); return; }
  } catch { /* fall back to the plain file */ }
  const file = e.dataTransfer.files[0];
  if (file) useSource(fileSource(file), file.name);
});

function syncStageSize() {
  const stage = $("stage");
  if (!stage) return;
  const vv = window.visualViewport;
  const w = Math.round(vv ? vv.width : window.innerWidth);
  const h = Math.round(vv ? vv.height : window.innerHeight);
  stage.style.width = w + "px";
  stage.style.height = h + "px";
}
window.addEventListener("resize", syncStageSize);
window.addEventListener("orientationchange", () => setTimeout(syncStageSize, 120));
window.visualViewport?.addEventListener("resize", syncStageSize);
document.addEventListener("fullscreenchange", () => setTimeout(syncStageSize, 60));

async function start() {
  if (gameStarted) return;
  $("start").disabled = true;
  $("bar").hidden = false;
  startAudio();
  log("loading engine…");
  await engine;
  const initialMap = params.get("launch") || $("map").value;
  if (!mountedCommon) {
    await mountPart("common", 0, 0.7);
    mountedCommon = true;
    $("bar").value = 0.7;
  }
  await ensureMapMounted(initialMap, 0.7, 0.3);
  $("bar").value = 1;
  await restoreSaved();
  gameStarted = true;
  document.body.classList.add("running");
  syncStageSize();
  $("mp-slot").appendChild($("mp"));
  $("mp").open = true;
  $("iw4l-canvas").focus();
  enableTouch({ force: params.has("touch") });
  if (params.has("noshadow")) set_shadows(0);
  if (params.has("shadowdark")) set_shadows(2);
  // Wait two frames so #stage finishes layout before winit reads its dimensions.
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  syncStageSize();
  if (params.has("launch")) run_map(params.get("launch")); else run();
}

$("start").addEventListener("click", () => { startAudio(); start().catch((e) => { $("start").disabled = false; log("error: " + e, "err"); }); });
async function loadFromPackUrl(url, remember = false) {
  picked("connecting to " + url + "…");
  const src = await urlSource(url);
  const ok = await useSource(src, "game pack (" + url + ")");
  if (ok && remember) localStorage.setItem("iw4l.packUrl", url);
  return ok;
}

$("load-url").addEventListener("click", () => {
  const url = $("pack-url").value.trim();
  if (!url) return;
  loadFromPackUrl(url, true).catch((e) => {
    picked("URL error: " + e.message, "bad");
    log("URL load failed: " + e.message, "err");
  });
});

(async () => {
  const savedUrl = localStorage.getItem("iw4l.packUrl") || "";
  if (savedUrl) $("pack-url").value = savedUrl;
  const isLocal = location.hostname === "localhost" || location.hostname === "127.0.0.1";
  const candidates = [
    packUrl,
    globalThis.IW4L_PACK_URL,
    savedUrl,
    isLocal ? "/packout/mw2.iw4pk" : "./mw2.iw4pk",
  ].filter(Boolean);

  for (const url of candidates) {
    try {
      if (await loadFromPackUrl(url, false)) {
        $("pack-url").value = url;
        if (params.has("autostart")) {
          start().catch((e) => log("error: " + e, "err"));
        }
        return;
      }
    } catch {
      // Try next candidate silently.
    }
  }
  picked("no file selected — choose a local .iw4pk or paste a direct URL");
  $("source-box").open = true;
  tryResume();
})();

// Fullscreen & Slide-Over Drawer (Multiplayer / Controls)
const drawer = $("drawer");
function openDrawer(tab) {
  const isMp = tab === "mp";
  $("tab-mp").classList.toggle("active", isMp);
  $("tab-ctrl").classList.toggle("active", !isMp);
  $("mp-slot").hidden = !isMp;
  $("ctrl-slot").hidden = isMp;
  drawer.classList.add("open");
  if (document.pointerLockElement) document.exitPointerLock?.();
  updateAimBanner();
}
function closeDrawer() {
  drawer.classList.remove("open");
  $("iw4l-canvas").focus();
  updateAimBanner();
}
$("tab-mp").addEventListener("click", () => openDrawer("mp"));
$("tab-ctrl").addEventListener("click", () => openDrawer("ctrl"));
$("drawer-close").addEventListener("click", closeDrawer);

$("fs-toggle").addEventListener("click", () => {
  if (document.fullscreenElement) {
    document.exitFullscreen?.().catch(() => {});
  } else {
    document.documentElement.requestFullscreen?.().catch(() => {});
  }
});
document.addEventListener("fullscreenchange", () => {
  $("fs-toggle").textContent = document.fullscreenElement ? "Exit" : "Full";
});
$("ctrl-toggle").addEventListener("click", () => {
  if (drawer.classList.contains("open") && !$("ctrl-slot").hidden) closeDrawer();
  else openDrawer("ctrl");
});

// ---- Browser FPS controls: raw Pointer Lock, right-click ADS, key hygiene ----
const canvas = $("iw4l-canvas");
let lastWantedLock = false;

function requestRawPointerLock() {
  if (document.pointerLockElement === canvas) return;
  try {
    const p = canvas.requestPointerLock?.({ unadjustedMovement: true });
    if (p && typeof p.catch === "function") {
      p.catch(() => { try { canvas.requestPointerLock?.(); } catch {} });
    }
  } catch {
    try { canvas.requestPointerLock?.(); } catch {}
  }
}

function updateAimBanner() {
  const want = gameStarted && engineReady && typeof want_pointer_lock === "function" && want_pointer_lock();
  const locked = document.pointerLockElement === canvas;
  const panelOpen = drawer.classList.contains("open");
  $("aim-banner").classList.toggle("show", Boolean(want && !locked && !panelOpen));
  if (!want && locked) {
    document.exitPointerLock?.();
  }
  if (want !== lastWantedLock) {
    lastWantedLock = want;
    setTouchMode(want ? "game" : "menu");
  }
  if (gameStarted && engineReady && typeof is_ads_active === "function") {
    syncAdsState(is_ads_active());
  }
}

canvas.addEventListener("contextmenu", (e) => e.preventDefault());
canvas.addEventListener("auxclick", (e) => e.preventDefault());
canvas.addEventListener("pointerdown", (e) => {
  if (e.pointerType === "touch") return;
  canvas.focus();
  if (drawer.classList.contains("open")) closeDrawer();
  if (gameStarted && engineReady && typeof want_pointer_lock === "function" && want_pointer_lock()) {
    requestRawPointerLock();
  }
});
$("aim-resume").addEventListener("click", () => {
  canvas.focus();
  requestRawPointerLock();
});
$("aim-pause").addEventListener("click", () => {
  canvas.focus();
  canvas.dispatchEvent(new KeyboardEvent("keydown", { code: "Escape", key: "Escape", bubbles: true, cancelable: true }));
  setTimeout(() => {
    canvas.dispatchEvent(new KeyboardEvent("keyup", { code: "Escape", key: "Escape", bubbles: true, cancelable: true }));
  }, 50);
});
document.addEventListener("pointerlockchange", updateAimBanner);
document.addEventListener("pointerlockerror", updateAimBanner);

// Keep browser defaults (Tab focus ring, Space scroll, Alt menu, side buttons) from
// stealing focus while the player is in the game.
window.addEventListener("keydown", (e) => {
  if (!gameStarted) return;
  const tag = document.activeElement?.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
  if (e.code === "Tab" || e.code === "Space" || e.code === "AltLeft" || e.code === "AltRight" || e.code.startsWith("Arrow")) {
    e.preventDefault();
  }
}, { capture: true });
window.addEventListener("mouseup", (e) => {
  if (gameStarted && (e.button === 3 || e.button === 4)) e.preventDefault();
});

// ---- Multiplayer: swap invite/answer, then live lobby controls ----
let room = null;
let roomRole = "none"; // "none" | "host" | "guest"
let engineReady = false;
const engine = init().then(() => { engineReady = true; });
const peers = $("peers");
const peerRow = new Map();

function showPeer(id, text, cls) {
  let li = peerRow.get(id);
  if (!li) { li = document.createElement("li"); peers.appendChild(li); peerRow.set(id, li); }
  li.textContent = text;
  li.className = cls || "";
}

async function copyText(btn, text) {
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    const prev = btn.textContent;
    btn.textContent = "Copied!";
    setTimeout(() => { btn.textContent = prev; }, 1400);
  } catch {
    log("clipboard unavailable — select and copy manually", "err");
  }
}

const LANES = ["control", "data", "bulk"];

function wire(r) {
  r.onOpen = async (id) => {
    await engine;
    net_open(id);
    const label = roomRole === "guest" ? "Host" : "Player " + id;
    showPeer(id, label + ": connected, checking route…", "ok");
    const path = await r.path(id);
    showPeer(id, label + ": " + describePath(path), "ok");
    refreshNetStatus();
  };
  r.onState = (id, state) => {
    const label = roomRole === "guest" ? "Host" : "Player " + id;
    if (state === "reconnecting") {
      showPeer(id, label + ": connection interrupted, waiting to recover…", "warn-txt");
    } else if (state === "connected") {
      r.path(id).then((p) => showPeer(id, label + ": " + describePath(p), "ok"));
    }
  };
  r.onMessage = (id, lane, bytes) => net_message(id, LANES.indexOf(lane), bytes);
  r.onClose = (id, why) => {
    net_close(id);
    const label = roomRole === "guest" ? "Host" : "Player " + id;
    showPeer(id, label + ": disconnected (" + why + ")", "");
    refreshNetStatus();
  };
}

// Pump audio & WebRTC relay from a Web Worker timer so background tabs are not
// throttled to 1 Hz (important when testing two tabs or briefly alt-tabbing).
function pumpTick() {
  if (!engineReady) return;
  audio_tick();
  pumpAudioWorklet();
  const packed = net_tick();
  if (!packed.length) return;
  const view = new DataView(packed.buffer, packed.byteOffset, packed.byteLength);
  for (let at = 0; at < packed.length;) {
    const member = view.getUint32(at, true), lane = packed[at + 4], len = view.getUint32(at + 5, true);
    room?.send(member, LANES[lane], packed.subarray(at + 9, at + 9 + len));
    at += 9 + len;
  }
}

try {
  const wBlob = new Blob(["setInterval(() => postMessage(0), 8);"], { type: "application/javascript" });
  const pumpWorker = new Worker(URL.createObjectURL(wBlob));
  pumpWorker.onmessage = pumpTick;
} catch {
  setInterval(pumpTick, 8);
}

let pending = null;
let signalConn = null;
const activeSignalUrl = () =>
  params.get("signal") || globalThis.IW4L_SIGNAL_URL || localStorage.getItem("iw4l.signal") || "";

async function newInvite() {
  $("invite").value = "";
  $("invite").placeholder = "Gathering ICE candidates…";
  $("copy-invite-link").disabled = true;
  $("copy-invite").disabled = true;
  const { member, code } = await room.invite();
  pending = member;
  $("invite").value = code;
  $("answer").value = "";
  $("copy-invite-link").disabled = false;
  $("copy-invite").disabled = false;
}

$("host-new").addEventListener("click", () => {
  signalConn?.close(); signalConn = null;
  room?.close();
  peerRow.clear();
  peers.replaceChildren();
  roomRole = "host";
  room = new Host();
  wire(room);
  $("host-box").hidden = false;
  $("join-box").hidden = true;
  const sig = activeSignalUrl();
  if (sig) {
    const code = randomRoomCode();
    $("room-code").value = code;
    $("signal-box").hidden = false;
    $("signal-host-row").hidden = false;
    $("signal-join-row").hidden = true;
    signalConn = attachSignalHost(room, sig, code, (msg) => {
      $("signal-hint").textContent = msg;
      log(msg, "ok");
    });
  } else {
    $("signal-box").hidden = true;
  }
  newInvite().catch((e) => log("error: " + e, "err"));
  refreshNetStatus();
});
$("another").addEventListener("click", () => newInvite().catch((e) => log("error: " + e, "err")));
$("copy-invite").addEventListener("click", () => copyText($("copy-invite"), $("invite").value));
$("copy-invite-link").addEventListener("click", () => {
  const code = $("invite").value.trim();
  if (!code) return;
  const url = `${location.origin}${location.pathname}#invite=${code}`;
  copyText($("copy-invite-link"), url);
});
$("copy-room-link").addEventListener("click", () => {
  const code = $("room-code").value.trim();
  if (!code) return;
  const sig = activeSignalUrl();
  const q = sig && !globalThis.IW4L_SIGNAL_URL ? `?signal=${encodeURIComponent(sig)}` : "";
  const url = `${location.origin}${location.pathname}${q}#room=${code}`;
  copyText($("copy-room-link"), url);
});
$("accept").addEventListener("click", () =>
  room.accept(pending, $("answer").value)
    .then(() => {
      log("friend connecting…", "ok");
      $("answer").value = "";
    })
    .catch((e) => log("error: " + e.message, "err"))
);

async function createAnswerFromInvite() {
  const code = $("host-invite").value.trim();
  if (!code) return;
  $("my-answer").value = "";
  $("my-answer").placeholder = "Gathering ICE candidates…";
  $("copy-answer").disabled = true;
  const answer = await room.join(code);
  $("my-answer").value = answer;
  $("copy-answer").disabled = false;
  log("answer ready — send it back to the host", "ok");
}

function joinByRoomCode(rawCode) {
  const sig = activeSignalUrl();
  const code = String(rawCode || "").trim().toUpperCase();
  if (!sig || !code) return;
  signalConn?.close();
  room?.close();
  peerRow.clear();
  peers.replaceChildren();
  roomRole = "guest";
  room = new Guest();
  wire(room);
  $("join-box").hidden = false;
  $("host-box").hidden = true;
  $("signal-box").hidden = false;
  $("signal-host-row").hidden = true;
  $("signal-join-row").hidden = false;
  $("join-room-code").value = code;
  signalConn = attachSignalGuest(room, sig, code, (msg) => {
    $("signal-hint").textContent = msg;
    log(msg, "ok");
  });
}

$("join-new").addEventListener("click", () => {
  signalConn?.close(); signalConn = null;
  room?.close();
  peerRow.clear();
  peers.replaceChildren();
  roomRole = "guest";
  room = new Guest();
  wire(room);
  $("join-box").hidden = false;
  $("host-box").hidden = true;
  const sig = activeSignalUrl();
  $("signal-box").hidden = !sig;
  $("signal-host-row").hidden = true;
  $("signal-join-row").hidden = !sig;
  refreshNetStatus();
});
$("join-room-btn").addEventListener("click", () => joinByRoomCode($("join-room-code").value));
$("make-answer").addEventListener("click", () =>
  createAnswerFromInvite().catch((e) => log("error: " + e.message, "err"))
);
$("copy-answer").addEventListener("click", () => copyText($("copy-answer"), $("my-answer").value));

// Shareable #invite=IW4L1... or #room=XXXXXX link auto-opens the Join flow.
{
  const hashRoom = location.hash.match(/room=([A-Za-z0-9_-]{4,16})/i);
  const hashInvite = location.hash.match(/IW4L1\.[A-Za-z0-9_-]+/);
  if (hashRoom && activeSignalUrl()) {
    $("mp").open = true;
    joinByRoomCode(hashRoom[1]);
  } else if (hashInvite) {
    $("mp").open = true;
    roomRole = "guest";
    room = new Guest();
    wire(room);
    $("join-box").hidden = false;
    $("host-box").hidden = true;
    $("host-invite").value = hashInvite[0];
    createAnswerFromInvite().catch((e) => log("invite error: " + e.message, "err"));
  }
}

// Signaling & TURN relay configuration in localStorage
{
  const savedSignal = localStorage.getItem("iw4l.signal") || "";
  if (savedSignal) $("signal-url").value = savedSignal;
  try {
    const saved = JSON.parse(localStorage.getItem("iw4l.turn") || "null");
    if (saved) {
      $("turn-url").value = Array.isArray(saved.urls) ? saved.urls.join(",") : (saved.urls || "");
      $("turn-user").value = saved.username || "";
      $("turn-pass").value = saved.credential || "";
    }
  } catch {}
  $("turn-save").addEventListener("click", () => {
    const sig = $("signal-url").value.trim();
    if (sig) localStorage.setItem("iw4l.signal", sig);
    else localStorage.removeItem("iw4l.signal");
    const urls = $("turn-url").value.trim();
    if (!urls) {
      localStorage.removeItem("iw4l.turn");
    } else {
      localStorage.setItem("iw4l.turn", JSON.stringify({
        urls,
        username: $("turn-user").value.trim(),
        credential: $("turn-pass").value,
      }));
    }
    $("turn-msg").textContent = "Saved. Click Host/Join again to apply.";
  });
  $("turn-clear").addEventListener("click", () => {
    localStorage.removeItem("iw4l.signal");
    localStorage.removeItem("iw4l.turn");
    $("signal-url").value = "";
    $("turn-url").value = "";
    $("turn-user").value = "";
    $("turn-pass").value = "";
    $("turn-msg").textContent = "Cleared.";
  });
}

// Diagnostic: start the engine with no game files to see how far it gets.
if (params.has("bare")) {
  (async () => {
    log("bare start: webgpu=" + !!navigator.gpu + " isolated=" + self.crossOriginIsolated);
    await engine;
    document.body.classList.add("running");
    run();
  })().catch((e) => log("error: " + e, "err"));
}

// Diagnostic: host and guest in one tab, exchange codes, ping both channels.
if (params.has("rtctest")) {
  (async () => {
    const host = new Host(), guest = new Guest();
    const t0 = performance.now();
    const seen = new Set();
    const enc = new TextEncoder(), dec = new TextDecoder();
    const blob = new Uint8Array(300000).map((_, i) => (i * 31) & 255);
    const sum = (b) => b.reduce((n, x) => (n * 33 + x) >>> 0, 5381);
    host.onMessage = (id, lane, b) => {
      seen.add("host<-" + lane + ":" + dec.decode(b));
      if (lane === "bulk") seen.add(dec.decode(b) === "sum:" + sum(blob) ? "bulk-ok" : "bulk-bad");
      log("host got " + lane + " " + dec.decode(b));
    };
    guest.onMessage = (id, lane, b) => {
      if (b.length === blob.length) { guest.send(0, "bulk", enc.encode("sum:" + sum(b))); return; }
      log("guest got " + lane + " " + dec.decode(b));
      guest.send(0, lane, enc.encode("pong"));
    };
    host.onOpen = async (id) => {
      host.send(id, "bulk", blob);
      log("RTCTEST open after " + Math.round(performance.now() - t0) + " ms");
      host.send(id, "control", enc.encode("ping"));
      host.send(id, "data", enc.encode("ping"));
      log("RTCTEST path " + await host.path(id));
    };
    const { member, code } = await host.invite();
    log("RTCTEST invite " + code.length + " chars");
    const answer = await guest.join(code);
    log("RTCTEST answer " + answer.length + " chars");
    await host.accept(member, answer);
    await new Promise((r) => setTimeout(r, 6000));
    log("RTCTEST result " + (seen.has("host<-control:pong") && seen.has("host<-data:pong") && seen.has("bulk-ok") ? "PASS" : "FAIL " + [...seen]));
  })().catch((e) => log("RTCTEST error: " + e, "err"));
}

$("mp-toggle").addEventListener("click", () => {
  if (drawer.classList.contains("open") && !$("mp-slot").hidden) closeDrawer();
  else openDrawer("mp");
});

// Lobby / Match actions with automatic map shard mounting
const matchMap = () => $("mp-map").value || params.get("launch") || $("map").value;
const matchMode = () => $("mp-mode").value || "war";

$("eng-host").addEventListener("click", async () => {
  try {
    const map = matchMap(), mode = matchMode();
    await ensureMapMounted(map);
    net_host(map, mode);
    log(`opening room on ${MAP_NAMES[map] || map} (${MODE_NAMES[mode] || mode})…`, "ok");
  } catch (e) { log("error: " + e.message, "err"); }
});

$("eng-update").addEventListener("click", async () => {
  try {
    const map = matchMap(), mode = matchMode();
    await ensureMapMounted(map);
    net_update_lobby(map, mode);
    log(`updating lobby to ${MAP_NAMES[map] || map} (${MODE_NAMES[mode] || mode})…`, "ok");
  } catch (e) { log("error: " + e.message, "err"); }
});

$("eng-join").addEventListener("click", async () => {
  try {
    const st = engineReady && typeof net_status === "function" ? JSON.parse(net_status()) : null;
    const first = st?.adverts?.[0];
    if (first?.map) await ensureMapMounted(first.map);
    net_join_first();
    log("joining the host's room…", "ok");
  } catch (e) { log("error: " + e.message, "err"); }
});

$("eng-start").addEventListener("click", async () => {
  try {
    const map = matchMap(), mode = matchMode();
    await ensureMapMounted(map);
    net_start(map, mode);
    log(`starting match on ${MAP_NAMES[map] || map} (${MODE_NAMES[mode] || mode})…`, "ok");
  } catch (e) { log("error: " + e.message, "err"); }
});

$("eng-leave").addEventListener("click", () => {
  if (typeof net_leave === "function") {
    net_leave();
    log("leaving room…");
  }
});

let lastRoomsKey = "";
let autoMountInFlight = null;
function refreshNetStatus() {
  if (!engineReady || typeof net_status !== "function") return;
  let st;
  try { st = JSON.parse(net_status()); } catch { return; }

  inMatchNow = Boolean(st.room?.inMatch);
  if (st.phase === "joined" && st.room?.map && st.room.map !== mountedMap && !inMatchNow && !autoMountInFlight) {
    const targetMap = st.room.map;
    autoMountInFlight = ensureMapMounted(targetMap)
      .catch((e) => log("map sync error: " + e.message, "err"))
      .finally(() => { autoMountInFlight = null; });
  }
  const statusEl = $("mp-status");
  const isHosting = st.phase === "hosting";
  const isJoined = st.phase === "joined";
  const active = isHosting || isJoined;

  $("eng-host").hidden = isHosting || isJoined || roomRole === "guest";
  $("eng-update").hidden = !isHosting || inMatchNow;
  $("eng-start").hidden = !isHosting || inMatchNow;
  $("eng-join").hidden = isHosting || isJoined || !st.hostLinkOpen;
  $("eng-leave").hidden = !active;

  // HUD badge
  const peerCount = st.room ? st.room.players : (st.guestLinks + (st.hostLinkOpen ? 1 : 0));
  $("mp-toggle").textContent = peerCount > 0 ? `MP (${peerCount})` : "MP";

  if (isHosting && st.room) {
    const mName = MAP_NAMES[st.room.map] || st.room.map;
    const gName = MODE_NAMES[st.room.mode] || st.room.mode;
    const who = (st.room.memberNames || []).filter(Boolean).join(", ");
    statusEl.className = "ok";
    statusEl.innerHTML = "";
    statusEl.append(document.createTextNode(
      `${st.room.inMatch ? "In match" : "Hosting lobby"} · ${mName} · ${gName} · ${st.room.players}/${st.room.maxPlayers}`
    ));
    if (who) {
      const sub = document.createElement("span");
      sub.className = "sub";
      sub.textContent = "Players: " + who;
      statusEl.append(sub);
    }
  } else if (isJoined && st.room) {
    const mName = MAP_NAMES[st.room.map] || st.room.map;
    const gName = MODE_NAMES[st.room.mode] || st.room.mode;
    const who = (st.room.memberNames || []).filter(Boolean).join(", ");
    statusEl.className = "ok";
    statusEl.innerHTML = "";
    statusEl.append(document.createTextNode(
      `${st.room.inMatch ? "In match" : "In host's lobby"} · ${mName} · ${gName} · ${st.room.players}/${st.room.maxPlayers}`
    ));
    if (who) {
      const sub = document.createElement("span");
      sub.className = "sub";
      sub.textContent = "Players: " + who;
      statusEl.append(sub);
    }
  } else if (st.phase === "failed") {
    statusEl.className = "bad";
    statusEl.textContent = "Multiplayer error: " + (st.error || "connection failed");
  } else if (st.phase === "connecting" || st.phase === "joining") {
    statusEl.className = "";
    statusEl.textContent = st.phase === "joining" ? "Joining host's room…" : "Opening room…";
  } else if (st.hostLinkOpen) {
    statusEl.className = "ok";
    statusEl.textContent = st.adverts?.length
      ? `Connected to host · ${st.adverts.length} room available`
      : "Connected to host · waiting for host to open a room…";
  } else if (st.guestLinks > 0) {
    statusEl.className = "ok";
    statusEl.textContent = `${st.guestLinks} friend${st.guestLinks === 1 ? "" : "s"} connected · click Open room to start a lobby`;
  } else {
    statusEl.className = "";
    statusEl.textContent = "Not connected. Host a match or join a friend below.";
  }

  // Render live room list for guests
  const adverts = st.adverts || [];
  const roomsKey = JSON.stringify(adverts) + "|" + active;
  if (roomsKey !== lastRoomsKey) {
    lastRoomsKey = roomsKey;
    const ul = $("rooms");
    ul.replaceChildren();
    if (!active && st.hostLinkOpen && adverts.length) {
      for (const adv of adverts) {
        const li = document.createElement("li");
        const span = document.createElement("span");
        const mName = MAP_NAMES[adv.map] || adv.map;
        const gName = MODE_NAMES[adv.mode] || adv.mode;
        span.textContent = `${adv.name || "Host room"} · ${mName} · ${gName} (${adv.players}/${adv.maxPlayers}${adv.inMatch ? " · Live" : ""})`;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "btn sm";
        btn.textContent = "Join";
        btn.onclick = async () => {
          try {
            if (adv.map) await ensureMapMounted(adv.map);
            net_join_first();
            log(`joining ${mName}…`, "ok");
          } catch (e) { log("error: " + e.message, "err"); }
        };
        li.append(span, btn);
        ul.append(li);
      }
    }
  }
}

setInterval(() => { refreshNetStatus(); updateAimBanner(); }, 150);

// Sound: the engine mixes in wasm; an AudioWorkletNode pulls stereo blocks fed
// from the pump timer (falls back to ScriptProcessorNode if worklets are unavailable).
let audioCtx = null;
let audioWorkletNode = null;
let audioScheduledUntil = 0;

function pumpAudioWorklet() {
  if (!audioCtx || !audioWorkletNode || audioCtx.state !== "running" || !engineReady) return;
  const now = audioCtx.currentTime;
  const sr = audioCtx.sampleRate;
  // Maintain ~45 ms cushion ahead of hardware clock, clamped to avoid runaway after tab pause.
  if (audioScheduledUntil < now || audioScheduledUntil > now + 0.15) {
    audioScheduledUntil = now;
  }
  const target = now + 0.045;
  while (audioScheduledUntil < target) {
    const frames = 512;
    const pcm = audio_pull(frames, sr);
    let peak = 0;
    for (let i = 0; i < pcm.length; i++) peak = Math.max(peak, Math.abs(pcm[i]));
    const copy = new Float32Array(pcm);
    audioWorkletNode.port.postMessage(copy, [copy.buffer]);
    audioScheduledUntil += frames / sr;
    const stat = (window.__audio ||= { blocks: 0, peak: 0, state: "", mode: "worklet" });
    stat.blocks++; stat.peak = Math.max(stat.peak, peak); stat.state = audioCtx.state;
  }
}

export function startAudio() {
  if (audioCtx) return;
  try {
    audioCtx = new AudioContext({ latencyHint: "interactive" });
    const resume = () => audioCtx.state !== "running" && audioCtx.resume();
    addEventListener("pointerdown", resume);
    addEventListener("keydown", resume);

    if (audioCtx.audioWorklet) {
      audioCtx.audioWorklet.addModule("./audio-worklet.js").then(() => {
        audioWorkletNode = new AudioWorkletNode(audioCtx, "iw4l-audio-out", {
          numberOfInputs: 0,
          numberOfOutputs: 1,
          outputChannelCount: [2],
        });
        audioWorkletNode.connect(audioCtx.destination);
      }).catch(() => attachScriptProcessorFallback());
    } else {
      attachScriptProcessorFallback();
    }
  } catch (e) { console.warn("audio unavailable", e); }
}

function attachScriptProcessorFallback() {
  if (!audioCtx || audioWorkletNode) return;
  try {
    const node = audioCtx.createScriptProcessor(2048, 0, 2);
    node.onaudioprocess = (e) => {
      if (!engineReady) return;
      const frames = e.outputBuffer.length;
      const pcm = audio_pull(frames, audioCtx.sampleRate);
      const l = e.outputBuffer.getChannelData(0), r = e.outputBuffer.getChannelData(1);
      let peak = 0;
      for (let i = 0; i < frames; i++) {
        l[i] = pcm[i * 2];
        r[i] = pcm[i * 2 + 1];
        peak = Math.max(peak, Math.abs(l[i]), Math.abs(r[i]));
      }
      const stat = (window.__audio ||= { blocks: 0, peak: 0, state: "", mode: "script" });
      stat.blocks++; stat.peak = Math.max(stat.peak, peak); stat.state = audioCtx.state;
    };
    node.connect(audioCtx.destination);
  } catch {}
}

// Touch layout follows the match: sticks while playing, pointer while a menu is up.
{
  let ownClient = "0"; // the hosting tab is client 0; a guest learns its number at signon
  const original = console.log.bind(console);
  console.log = (...args) => {
    original(...args);
    const line = typeof args[0] === "string" ? args[0] : "";
    let m;
    if ((m = line.match(/signon Active epoch=\d+ client=(\d+)/))) ownClient = m[1];
    else if (line.includes("spawn: script client=" + ownClient + " playing")) setTouchMode("game");
    else if (line.includes("menu open: ")) setTouchMode("menu");
  };
}

// Settings, class loadouts, profile and progression live in the engine's memory
// filesystem; keep them in IndexedDB so they survive a reload.
// If two tabs open in the same browser, the second tab gets an isolated account
// so local multi-tab multiplayer does not collide on AccountId.
const DB_NAME = "iw4l", STORE = "files";
let persistPrefix = params.get("profile") ? params.get("profile") + "::" : "";
let isolatedTab = false;

async function detectMultiTab() {
  if (persistPrefix || typeof BroadcastChannel === "undefined") return;
  const tabId = Math.random().toString(36).slice(2);
  const bc = new BroadcastChannel("iw4l-tab-lock");
  let otherActive = false;
  bc.onmessage = (e) => {
    if (e.data?.type === "ping" && e.data.from !== tabId && !isolatedTab) {
      bc.postMessage({ type: "busy", to: e.data.from });
    } else if (e.data?.type === "busy" && e.data.to === tabId) {
      otherActive = true;
    }
  };
  bc.postMessage({ type: "ping", from: tabId });
  await new Promise((r) => setTimeout(r, 120));
  if (otherActive) {
    isolatedTab = true;
    persistPrefix = "tab-" + tabId + "::";
    log("another IW4L tab is open: using an isolated guest account for this tab");
  }
}

function db() {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(DB_NAME, 1);
    open.onupgradeneeded = () => open.result.createObjectStore(STORE);
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
}

async function restoreSaved() {
  await detectMultiTab();
  if (isolatedTab) return; // fresh account for second tab in same browser
  try {
    const d = await db();
    const all = await new Promise((resolve, reject) => {
      const store = d.transaction(STORE).objectStore(STORE);
      const keys = store.getAllKeys(), vals = store.getAll();
      vals.onsuccess = () => resolve(keys.result.map((k, i) => [k, vals.result[i]]));
      vals.onerror = () => reject(vals.error);
    });
    let restored = 0;
    for (const [key, bytes] of all) {
      if (persistPrefix) {
        if (!String(key).startsWith(persistPrefix)) continue;
        persist_load(String(key).slice(persistPrefix.length), bytes);
        restored++;
      } else {
        if (String(key).includes("::")) continue;
        persist_load(String(key), bytes);
        restored++;
      }
    }
    if (restored) log("restored " + restored + " saved profile/setting file(s)");
  } catch (e) { console.warn("saved settings unavailable", e); }
}

let savedDigest = "";
async function saveChanged() {
  if (!engineReady || isolatedTab) return;
  const packed = persist_dump();
  const view = new DataView(packed.buffer, packed.byteOffset, packed.byteLength);
  const files = [];
  const text = new TextDecoder();
  for (let at = 0; at < packed.length;) {
    const plen = view.getUint32(at, true); at += 4;
    const path = text.decode(packed.subarray(at, at + plen)); at += plen;
    const len = view.getUint32(at, true); at += 4;
    files.push([path, packed.slice(at, at + len)]); at += len;
  }
  const digest = files.map(([p, b]) => p + ":" + b.length + ":" + b.reduce((h, x) => (h * 31 + x) | 0, 7)).join("|");
  if (digest === savedDigest) return;
  savedDigest = digest;
  try {
    const d = await db();
    const tx = d.transaction(STORE, "readwrite");
    for (const [path, bytes] of files) tx.objectStore(STORE).put(bytes, persistPrefix + path);
  } catch (e) { console.warn("could not save settings", e); }
}

setInterval(() => saveChanged().catch(() => {}), 5000);
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") saveChanged().catch(() => {}); });
addEventListener("pagehide", () => saveChanged().catch(() => {}));

window.__saved = async () => {
  const d = await db();
  return await new Promise((r) => {
    const q = d.transaction(STORE).objectStore(STORE).getAllKeys();
    q.onsuccess = () => r(q.result);
  });
};
