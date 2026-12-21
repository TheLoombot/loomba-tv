// Client-side "live channels": the wall clock + each channel's schedule.json decide what plays.
const DRIFT_TOLERANCE_SEC = 8;   // seek if we are further off than this
const DRIFT_CHECK_MS = 30000;
const SCHEDULE_REFRESH_MS = 10 * 60 * 1000;
const UP_NEXT_COUNT = 3;
const PREFETCH_LEAD_MS = 30000;      // start warming the next video this long before it begins
const PREFETCH_SEGMENTS = 3;         // how many of its first segments to fetch ahead of time
const CATCH_UP_THRESHOLD_SEC = 2;    // if a video starts further behind the clock than this, jump forward

// Where channels.json, schedules and video segments live (see config.js). Empty = same origin.
const MEDIA_BASE = String(window.MEDIA_BASE || "").replace(/\/+$/, "");
const media = path => (MEDIA_BASE ? MEDIA_BASE + "/" : "") + path;

const video = document.getElementById("v");
const nextEl = document.getElementById("next");
const statusEl = document.getElementById("status");
const overlayLabel = document.getElementById("overlay-label");
const overlayName = document.getElementById("overlay-name");
const channelBar = document.getElementById("channels");
const channelButtons = document.getElementById("channel-buttons");
const controls = document.getElementById("controls");
const muteBtn = document.getElementById("mute");
const volumeEl = document.getElementById("volume");
const fsBtn = document.getElementById("fs");
const progressEl = document.getElementById("progress");
const progressFill = document.getElementById("progress-fill");
const timeEl = document.getElementById("time");

let channels = [];       // from channels.json
let channel = null;      // channel currently tuned
let schedule = null;     // { epochMs, videos (sorted by id), cycleMs } for the tuned channel
let entries = [];        // concrete entries (with absolute startMs/endMs) for cycle windowCycle and the next
let windowCycle = null;  // which cycle `entries` was built for
let clockOffsetMs = 0;   // server time - local time, from the Date header
let current = null;      // entry currently loaded
let hls = null;
let tuneToken = 0;       // bumped on every channel change so stale async work can bail out
const warmed = new Set(); // entries whose playlist/first segments were already prefetched

const now = () => Date.now() + clockOffsetMs;
const sameEntry = (a, b) => !!(a && b && a.startMs === b.startMs && a.videoId === b.videoId);

// Learn the server's idea of "now" from this page's own origin. Reading the Date header of a
// cross-origin media response would need CORS to expose it, so we ask the page's host instead.
async function syncClock() {
  try {
    const res = await fetch(location.pathname, { method: "HEAD", cache: "no-store" });
    const dateHeader = res.headers.get("Date");
    if (dateHeader) clockOffsetMs = new Date(dateHeader).getTime() - Date.now();
  } catch (e) { /* fall back to the local clock */ }
}

async function fetchSchedule(channelId) {
  const res = await fetch(media(`channels/${channelId}/schedule.json`), { cache: "no-cache" });
  if (!res.ok) throw new Error("schedule fetch failed: " + res.status);
  const data = await res.json();
  // Sort by id so the order never depends on how the file happens to be written.
  const videos = data.videos
    .map(v => ({ ...v, durMs: Math.round(v.durationSec * 1000) }))
    .sort((a, b) => (a.videoId < b.videoId ? -1 : a.videoId > b.videoId ? 1 : 0));
  return { epochMs: Date.parse(data.epoch), videos,
           cycleMs: videos.reduce((sum, v) => sum + v.durMs, 0) };
}

// ---- deterministic per-cycle shuffle (every viewer computes the same order) ----
function hashString(str) {              // FNV-1a, 32-bit
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return h >>> 0;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function rawOrder(videos, channelId, k) {
  const rand = mulberry32((hashString(channelId) + Math.imul(k + 1, 0x9E3779B1)) >>> 0);
  const order = videos.slice();
  for (let i = order.length - 1; i > 0; i--) {   // Fisher-Yates
    const j = Math.floor(rand() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  return order;
}

// Order of cycle k. Avoids the same video playing twice in a row across the cycle boundary.
function cycleOrder(videos, channelId, k) {
  if (videos.length <= 2) return videos.slice();   // 2 videos simply alternate
  const order = rawOrder(videos, channelId, k);
  const prevRaw = rawOrder(videos, channelId, k - 1);
  const prevLast = prevRaw[prevRaw.length - 1];  // swaps only touch slots 0 and 1, so last is stable
  if (order[0].videoId === prevLast.videoId) [order[0], order[1]] = [order[1], order[0]];
  return order;
}

function buildEntries(sched, channelId, k) {
  const out = [];
  for (const kk of [k, k + 1]) {
    let t = sched.epochMs + kk * sched.cycleMs;
    for (const v of cycleOrder(sched.videos, channelId, kk)) {
      out.push({ ...v, startMs: t, endMs: t + v.durMs });
      t += v.durMs;
    }
  }
  return out;
}

function findCurrent(t) {
  return entries.find(e => e.startMs <= t && t < e.endMs) || null;
}

function renderInfo() {
  const chName = channel ? channel.name : "";
  if (!current) {
    overlayLabel.textContent = chName;
    overlayName.textContent = "Off air";
    nextEl.textContent = "";
    return;
  }
  overlayLabel.textContent = current.show ? `${chName} · ${current.show}` : chName;
  overlayName.textContent = current.title;
  const idx = entries.indexOf(current);
  nextEl.replaceChildren(...entries.slice(idx + 1, idx + 1 + UP_NEXT_COUNT).map(e => {
    const d = document.createElement("div");
    const time = new Date(e.startMs).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    d.textContent = `${time}  ${e.show ? e.show + " — " : ""}${e.title}`;
    return d;
  }));
}

function formatTime(sec) {
  sec = Math.max(0, Math.floor(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  const mm = h ? String(m).padStart(2, "0") : String(m);
  return (h ? h + ":" : "") + mm + ":" + String(s).padStart(2, "0");
}

// Progress through the current video, from the shared clock (not the player), so it always
// matches the schedule even while the video is buffering.
function updateProgress() {
  if (!current) {
    progressEl.style.display = "none";
    timeEl.textContent = "";
    return;
  }
  const total = current.durMs;
  const elapsed = Math.min(Math.max(now() - current.startMs, 0), total);
  const pct = total > 0 ? (elapsed / total) * 100 : 0;
  progressEl.style.display = "";
  progressFill.style.width = pct.toFixed(2) + "%";
  progressEl.setAttribute("aria-valuenow", String(Math.round(pct)));
  timeEl.textContent = `${formatTime(elapsed / 1000)} / ${formatTime(total / 1000)}`;
}

// Fetch the next video's playlist and first segments a little early. The responses land in the
// browser cache (and warm Cloudflare's edge cache), so when the boundary arrives the real load
// is mostly cache hits instead of several cold round trips in a row.
async function prefetchEntry(entry) {
  const key = entry.startMs + "|" + entry.videoId;
  if (warmed.has(key)) return;
  warmed.add(key);
  if (warmed.size > 50) warmed.delete(warmed.values().next().value);
  const base = media(`channels/${channel.id}/${entry.videoId}/`);
  try {
    const res = await fetch(base + "index.m3u8");
    if (!res.ok) return;
    const segs = (await res.text()).split("\n").map(l => l.trim())
      .filter(l => l && !l.startsWith("#")).slice(0, PREFETCH_SEGMENTS);
    await Promise.all(segs.map(async s => { const r = await fetch(base + s); await r.arrayBuffer(); }));
  } catch (e) { /* best effort only */ }
}

function stopPlayback() {
  if (hls) { hls.destroy(); hls = null; }
  video.pause();
  video.removeAttribute("src");
  video.load();
}

function play(entry, offsetSec) {
  current = entry;
  statusEl.textContent = "";
  renderInfo();
  const token = tuneToken;
  const t0 = performance.now();
  const src = media(`channels/${channel.id}/${entry.videoId}/index.m3u8`);
  if (hls) { hls.destroy(); hls = null; }
  if (window.Hls && Hls.isSupported()) {
    hls = new Hls({ startPosition: offsetSec, startFragPrefetch: true });
    hls.loadSource(src);
    hls.attachMedia(video);
    hls.on(Hls.Events.ERROR, (_, data) => { if (data.fatal) skipOnError(entry, token); });
  } else {
    // Safari: native HLS
    video.src = src;
    video.addEventListener("loadedmetadata", () => { video.currentTime = offsetSec; }, { once: true });
  }
  video.play().catch(() => { /* autoplay blocked; muted should normally pass */ });

  // When the first frame shows: log how long the transition took, and if we ended up well behind
  // the shared clock, jump forward so the picture matches the schedule and the progress bar.
  video.addEventListener("playing", () => {
    if (token !== tuneToken || !sameEntry(current, entry)) return;
    const expected = (now() - entry.startMs) / 1000;
    const lag = expected - video.currentTime;
    console.info(`[tv] "${entry.title}": ${Math.round(performance.now() - t0)} ms to first frame, ` +
                 `${lag.toFixed(1)} s behind the clock`);
    if (lag > CATCH_UP_THRESHOLD_SEC && expected < entry.durationSec - 2) video.currentTime = expected;
  }, { once: true });
}

function skipOnError(entry, token) {
  statusEl.textContent = "Playback problem; moving on…";
  const idx = entries.findIndex(e => sameEntry(e, entry));
  const next = entries[idx + 1];
  if (next) setTimeout(() => { if (token === tuneToken) play(next, 0); }, 2000);
}

function tick() {
  if (!channel || !schedule || !schedule.videos.length || !(schedule.cycleMs > 0)) { updateProgress(); return; }
  const t = now();
  const k = Math.floor((t - schedule.epochMs) / schedule.cycleMs);
  if (k !== windowCycle) {   // first tick, new cycle, or schedule refreshed
    entries = buildEntries(schedule, channel.id, k);
    windowCycle = k;
  }
  const shouldBe = findCurrent(t);
  if (!sameEntry(shouldBe, current)) {
    if (!shouldBe) { current = null; renderInfo(); updateProgress(); return; }
    play(shouldBe, (t - shouldBe.startMs) / 1000);
  } else if (shouldBe !== current) {
    // schedule was refreshed; keep playing, just re-point at the new object
    current = shouldBe;
    renderInfo();
  }
  const idx = current ? entries.findIndex(e => sameEntry(e, current)) : -1;
  if (idx >= 0 && entries[idx + 1] && entries[idx + 1].startMs - t < PREFETCH_LEAD_MS) {
    prefetchEntry(entries[idx + 1]);
  }
  updateProgress();
}

function checkDrift() {
  if (!current || video.paused || video.seeking) return;
  const expected = (now() - current.startMs) / 1000;
  if (Math.abs(video.currentTime - expected) > DRIFT_TOLERANCE_SEC &&
      expected < current.durationSec) {
    video.currentTime = expected;
  }
}

// ---- channels ----
function renderChannelButtons() {
  channelButtons.replaceChildren(...channels.map(c => {
    const b = document.createElement("button");
    b.textContent = c.name;
    b.dataset.id = c.id;
    b.addEventListener("click", () => tune(c.id));
    return b;
  }));
  channelBar.classList.toggle("hidden", channels.length < 2);
  highlightChannel();
}

function highlightChannel() {
  for (const b of channelButtons.children) {
    const active = channel && b.dataset.id === channel.id;
    b.classList.toggle("active", !!active);
    b.setAttribute("aria-pressed", String(!!active));
  }
}

async function tune(channelId) {
  const target = channels.find(c => c.id === channelId);
  if (!target) return;
  if (channel && channel.id === target.id) return;
  const token = ++tuneToken;
  channel = target;
  current = null;
  schedule = null;
  entries = [];
  windowCycle = null;
  warmed.clear();
  stopPlayback();
  statusEl.textContent = "";
  localStorage.setItem("channel", target.id);
  if (location.hash !== "#" + target.id) history.replaceState(null, "", "#" + target.id);
  highlightChannel();
  renderInfo();
  try {
    const loaded = await fetchSchedule(target.id);
    if (token !== tuneToken) return;   // viewer already moved on
    schedule = loaded;
    tick();
  } catch (e) {
    if (token !== tuneToken) return;
    statusEl.textContent = "Could not load schedule.";
    console.error(e);
  }
}

function stepChannel(delta) {
  if (channels.length < 2) return;
  const i = channel ? channels.findIndex(c => c.id === channel.id) : 0;
  tune(channels[(i + delta + channels.length) % channels.length].id);
}

document.addEventListener("keydown", e => {
  if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
  if (e.target && e.target.tagName === "INPUT") return;   // let the volume slider keep its arrow keys
  if (e.key === "ArrowUp") { e.preventDefault(); stepChannel(-1); }
  else if (e.key === "ArrowDown") { e.preventDefault(); stepChannel(1); }
});

window.addEventListener("hashchange", () => tune(location.hash.slice(1)));

async function refreshSchedule() {
  if (!channel) return;
  const token = tuneToken, id = channel.id;
  try {
    const loaded = await fetchSchedule(id);
    if (token === tuneToken) { schedule = loaded; windowCycle = null; }  // rebuilt on next tick
  } catch (e) { console.error(e); }
}

// ---- volume / mute controls ----
function syncControls() {
  const silent = video.muted || video.volume === 0;
  // Slider stays hidden until the viewer has unmuted for the first time.
  controls.classList.toggle("pre-unmute", !userHasInteracted && video.muted);
  muteBtn.textContent = silent ? "Unmute" : "Mute";
  muteBtn.setAttribute("aria-label", muteBtn.textContent);
  volumeEl.value = video.muted ? 0 : video.volume;
}

let userHasInteracted = false;
const savedVolume = parseFloat(localStorage.getItem("volume"));
if (!Number.isNaN(savedVolume)) video.volume = Math.min(1, Math.max(0, savedVolume));

// iOS Safari ignores programmatic volume (it stays at 1); hide the slider there.
{
  const before = video.volume;
  video.volume = before === 0.5 ? 0.4 : 0.5;
  if (video.volume === before) volumeEl.classList.add("hidden");
  video.volume = before;
}

muteBtn.addEventListener("click", () => {
  userHasInteracted = true;
  if (video.muted || video.volume === 0) {
    video.muted = false;
    if (video.volume === 0) video.volume = 0.5;
  } else {
    video.muted = true;
  }
  video.play();
});

volumeEl.addEventListener("input", () => {
  userHasInteracted = true;
  const v = parseFloat(volumeEl.value);
  video.volume = v;
  video.muted = v === 0;
  localStorage.setItem("volume", String(v));
});

video.addEventListener("volumechange", syncControls);

fsBtn.addEventListener("click", () => {
  const stage = document.getElementById("stage");
  if (document.fullscreenElement) document.exitFullscreen();
  else (stage.requestFullscreen || stage.webkitRequestFullscreen || (() => video.webkitEnterFullscreen?.())).call(stage);
});

syncControls();

(async function main() {
  await syncClock();
  try {
    const res = await fetch(media("channels.json"), { cache: "no-cache" });
    if (!res.ok) throw new Error("channels fetch failed: " + res.status);
    channels = (await res.json()).channels.filter(c => c.videoCount > 0);
  } catch (e) {
    statusEl.textContent = "Could not load channels.";
    console.error(e);
    return;
  }
  if (!channels.length) { statusEl.textContent = "No channels yet."; return; }
  renderChannelButtons();
  const wanted = location.hash.slice(1) || localStorage.getItem("channel");
  await tune(channels.some(c => c.id === wanted) ? wanted : channels[0].id);
  setInterval(tick, 1000);
  setInterval(checkDrift, DRIFT_CHECK_MS);
  setInterval(refreshSchedule, SCHEDULE_REFRESH_MS);
  setInterval(syncClock, SCHEDULE_REFRESH_MS);
})();
