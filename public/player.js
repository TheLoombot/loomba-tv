// Client-side "live channel": the wall clock + schedule.json decide what plays.
const DRIFT_TOLERANCE_SEC = 8;   // seek if we are further off than this
const DRIFT_CHECK_MS = 30000;
const SCHEDULE_REFRESH_MS = 10 * 60 * 1000;
const UP_NEXT_COUNT = 3;

const video = document.getElementById("v");
const nextEl = document.getElementById("next");
const statusEl = document.getElementById("status");
const overlayName = document.getElementById("overlay-name");
const controls = document.getElementById("controls");
const muteBtn = document.getElementById("mute");
const volumeEl = document.getElementById("volume");
const fsBtn = document.getElementById("fs");

let entries = [];        // schedule entries with parsed start/end (ms)
let clockOffsetMs = 0;   // server time - local time, from the Date header
let current = null;      // entry currently loaded
let hls = null;

const now = () => Date.now() + clockOffsetMs;

async function loadSchedule() {
  const res = await fetch("schedule.json", { cache: "no-cache" });
  if (!res.ok) throw new Error("schedule fetch failed: " + res.status);
  const dateHeader = res.headers.get("Date");
  if (dateHeader) clockOffsetMs = new Date(dateHeader).getTime() - Date.now();
  const data = await res.json();
  entries = data.entries.map(e => {
    const start = Date.parse(e.start);
    return { ...e, startMs: start, endMs: start + e.durationSec * 1000 };
  });
}

function findCurrent(t) {
  return entries.find(e => e.startMs <= t && t < e.endMs) || null;
}

function renderInfo() {
  if (!current) { overlayName.textContent = "Off air"; nextEl.textContent = ""; return; }
  overlayName.textContent = current.title;
  const idx = entries.indexOf(current);
  nextEl.replaceChildren(...entries.slice(idx + 1, idx + 1 + UP_NEXT_COUNT).map(e => {
    const d = document.createElement("div");
    const time = new Date(e.startMs).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    d.textContent = `${time}  ${e.title}`;
    return d;
  }));
}

function play(entry, offsetSec) {
  current = entry;
  statusEl.textContent = "";
  renderInfo();
  const src = `videos/${entry.videoId}/index.m3u8`;
  if (hls) { hls.destroy(); hls = null; }
  if (window.Hls && Hls.isSupported()) {
    hls = new Hls({ startPosition: offsetSec });
    hls.loadSource(src);
    hls.attachMedia(video);
    hls.on(Hls.Events.ERROR, (_, data) => { if (data.fatal) skipOnError(entry); });
  } else {
    // Safari: native HLS
    video.src = src;
    video.addEventListener("loadedmetadata", () => { video.currentTime = offsetSec; }, { once: true });
  }
  video.play().catch(() => { /* autoplay blocked; muted should normally pass */ });
}

function skipOnError(entry) {
  statusEl.textContent = "Playback problem; moving on…";
  const idx = entries.indexOf(entry);
  const next = entries[idx + 1];
  if (next) setTimeout(() => play(next, 0), 2000);
}

function tick() {
  const t = now();
  const shouldBe = findCurrent(t);
  const sameEntry = (a, b) => a && b && a.startMs === b.startMs && a.videoId === b.videoId;
  if (!sameEntry(shouldBe, current)) {
    if (!shouldBe) { current = null; renderInfo(); return; }
    play(shouldBe, (t - shouldBe.startMs) / 1000);
  } else if (shouldBe !== current) {
    // schedule was refreshed; keep playing, just re-point at the new object
    current = shouldBe;
    renderInfo();
  }
}

function checkDrift() {
  if (!current || video.paused || video.seeking) return;
  const expected = (now() - current.startMs) / 1000;
  if (Math.abs(video.currentTime - expected) > DRIFT_TOLERANCE_SEC &&
      expected < current.durationSec) {
    video.currentTime = expected;
  }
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
  try {
    await loadSchedule();
  } catch (e) {
    statusEl.textContent = "Could not load schedule.";
    console.error(e);
    return;
  }
  tick();
  setInterval(tick, 1000);
  setInterval(checkDrift, DRIFT_CHECK_MS);
  setInterval(() => loadSchedule().catch(console.error), SCHEDULE_REFRESH_MS);
})();
