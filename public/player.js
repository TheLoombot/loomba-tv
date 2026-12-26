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
const tapPlay = document.getElementById("tap-play");
const nowTitle = document.getElementById("now-title");
const nowSub = document.getElementById("now-sub");
const channelNameEl = document.getElementById("channel-name");
const chanBox = document.getElementById("panel");
const muteBtn = document.getElementById("mute");
const progressEl = document.getElementById("progress");
const progressFill = document.getElementById("progress-fill");

let channels = [];       // from channels.json
let channel = null;      // channel currently tuned
let schedule = null;     // timeline of the tuned channel (see createTimeline)
let entries = [];        // concrete entries (absolute startMs/endMs) for cycle windowCycle and the next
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
  return createTimeline(await res.json(), channelId);
}

// ---- deterministic timeline: every viewer computes exactly the same thing ----
// The schedule lists the channel's shows, each with the number of "slots" (episodes) it airs per
// cycle. Each show keeps its own shuffled deck of episodes: its next episode comes off the deck,
// and the deck reshuffles only after every episode has aired. Shows are interleaved evenly.
// Nothing here uses randomness that is not seeded, so all viewers agree.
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

function seededShuffle(list, seed) {    // Fisher-Yates
  const rand = mulberry32(seed);
  const out = list.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

const byKey = key => (a, b) => (a[key] < b[key] ? -1 : a[key] > b[key] ? 1 : 0);

function createTimeline(data, channelId) {
  const epochMs = Date.parse(data.epoch);
  // Older flat schedules (one list of videos) behave as a single show that plays each video once.
  const rawShows = data.shows || [{ id: "_all", name: null, slots: data.videos.length, videos: data.videos }];
  const shows = rawShows.map(s => ({
    id: s.id, name: s.name || null, slots: Math.max(1, s.slots | 0),
    videos: s.videos.map(v => ({ ...v, durMs: Math.round(v.durationSec * 1000) })).sort(byKey("videoId")),
  })).sort(byKey("id"));
  const S = shows.length;
  const totalSlots = shows.reduce((sum, s) => sum + s.slots, 0);

  // The order of a show's episodes for its pass-th time through the deck.
  const rawDecks = new Map(), decks = new Map();
  const rawDeck = (si, pass) => {
    const key = si + "|" + pass;
    if (!rawDecks.has(key)) {
      const seed = (hashString(channelId + "|" + shows[si].id) + Math.imul(pass + 1, 0x9E3779B1)) >>> 0;
      rawDecks.set(key, seededShuffle(shows[si].videos, seed));
    }
    return rawDecks.get(key);
  };
  const deck = (si, pass) => {
    const key = si + "|" + pass;
    if (!decks.has(key)) {
      const n = shows[si].videos.length;
      let d = n <= 2 ? shows[si].videos.slice() : rawDeck(si, pass).slice();   // 1-2 episodes just alternate
      if (n > 2 && pass > 0) {   // never the same episode twice in a row across two passes
        const prevLast = rawDeck(si, pass - 1)[n - 1];   // swaps only touch slots 0 and 1, so the last is stable
        if (d[0].videoId === prevLast.videoId) [d[0], d[1]] = [d[1], d[0]];
      }
      decks.set(key, d);
    }
    return decks.get(key);
  };

  // Which show airs in each slot of cycle k: smooth weighted round-robin, so a show with more slots
  // is spread evenly through the cycle. Ties are broken by a per-cycle seeded order.
  const showSequence = (k, prevLastShow) => {
    const prio = seededShuffle([...Array(S).keys()], (hashString(channelId + "|order") + Math.imul(k + 1, 0x85EBCA6B)) >>> 0);
    const cur = new Array(S).fill(0), out = [];
    for (let step = 0; step < totalSlots; step++) {
      let best = -1;
      for (const i of prio) { cur[i] += shows[i].slots; if (best < 0 || cur[i] > cur[best]) best = i; }
      cur[best] -= totalSlots;
      out.push(best);
    }
    if (S > 1) {   // avoid the same show twice in a row, including across the cycle boundary
      if (out[0] === prevLastShow) {
        const j = out.findIndex(x => x !== prevLastShow);
        if (j > 0) [out[0], out[j]] = [out[j], out[0]];
      }
      for (let i = 1; i < out.length; i++) {
        if (out[i] === out[i - 1]) {
          const j = out.findIndex((x, idx) => idx > i && x !== out[i]);
          if (j > 0) [out[i], out[j]] = [out[j], out[i]];
        }
      }
    }
    return out;
  };

  // Cycles are built in order from the epoch, each starting where the previous one ended (cycle
  // length varies with which episodes come up). Built cycles are cached.
  const cycles = [];
  const cycle = k => {
    while (cycles.length <= k) {
      const i = cycles.length, prev = cycles[i - 1];
      const seq = showSequence(i, prev ? prev.lastShow : -1);
      const used = new Array(S).fill(0);
      let t = prev ? prev.endMs : epochMs;
      const startMs = t, list = [];
      for (const si of seq) {
        const g = i * shows[si].slots + used[si]++;      // how many of this show's episodes aired before
        const n = shows[si].videos.length;
        const v = deck(si, Math.floor(g / n))[g % n];
        list.push({ videoId: v.videoId, title: v.title, show: shows[si].name, durationSec: v.durationSec,
                    durMs: v.durMs, startMs: t, endMs: t + v.durMs });
        t += v.durMs;
      }
      cycles.push({ startMs, endMs: t, entries: list, lastShow: seq[seq.length - 1] });
    }
    return cycles[k];
  };

  return {
    epochMs,
    cycleIndexAt(t) {
      if (t < epochMs) return 0;
      let k = Math.max(0, cycles.length - 1);
      while (cycle(k).endMs <= t) k++;
      while (k > 0 && cycles[k].startMs > t) k--;
      return k;
    },
    window(k) { return cycle(k).entries.concat(cycle(k + 1).entries); },   // this cycle and the next
  };
}

function findCurrent(t) {
  return entries.find(e => e.startMs <= t && t < e.endMs) || null;
}

// Two display lines for an entry: show name first, then the episode title. A title that starts with the
// show name ("Looney Tunes - S1932E18 - Title") has it removed so it is not said twice; one that only
// mentions the show elsewhere, or has no show, stands alone on the first line.
function entryLines(e) {
  if (!e.show) return [e.title, ""];
  const lower = e.title.toLowerCase();
  for (const name of [e.show, e.show.replace(/\s*\(\d{4}\)\s*$/, "")]) {   // also try without a trailing "(2003)"
    const n = name.toLowerCase();
    if (n && lower.startsWith(n)) {
      const rest = e.title.slice(n.length).replace(/^[\s\-\u2013\u2014:._]+/, "");
      if (rest) return [e.show, rest];
    }
  }
  if (lower.includes(e.show.toLowerCase())) return [e.title, ""];
  return [e.show, e.title];
}

function renderInfo() {
  channelNameEl.textContent = channel ? channel.name : "";
  if (!current) {
    nextEl.replaceChildren();
    // While a channel is loading keep the previous title on screen ("Tuning…" shows in the status line);
    // only say "Off air" once we know the channel has nothing scheduled.
    if (schedule) { nowTitle.textContent = "Off air"; nowSub.textContent = ""; statusEl.textContent = ""; }
    else if (!nowTitle.textContent) nowTitle.textContent = "";
    return;
  }
  [nowTitle.textContent, nowSub.textContent] = entryLines(current);
  const idx = entries.indexOf(current);
  nextEl.replaceChildren(...entries.slice(idx + 1, idx + 1 + UP_NEXT_COUNT).map(e => {
    const tr = document.createElement("tr");
    const t = document.createElement("td"); t.className = "t";
    t.textContent = new Date(e.startMs).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    const n = document.createElement("td"); n.className = "n";
    const [main, sub] = entryLines(e);
    const b = document.createElement("b"); b.textContent = main; n.append(b);
    if (sub) { const s = document.createElement("span"); s.textContent = sub; n.append(s); }
    tr.append(t, n);
    return tr;
  }));
}

// Progress through the current video, from the shared clock (not the player), so it always
// matches the schedule even while the video is buffering.
function updateProgress() {
  if (!current) {
    // Nothing playing (tuning or off air): keep the empty track, just drop the fill.
    progressEl.style.display = "";
    progressFill.style.width = "0";
    progressEl.setAttribute("aria-valuenow", "0");
    return;
  }
  const total = current.durMs;
  const elapsed = Math.min(Math.max(now() - current.startMs, 0), total);
  const pct = total > 0 ? (elapsed / total) * 100 : 0;
  progressEl.style.display = "";
  progressFill.style.width = pct.toFixed(2) + "%";
  progressEl.setAttribute("aria-valuenow", String(Math.round(pct)));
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

// Start playback. Browsers can refuse even muted autoplay (iOS Low Power Mode, data saver); then the video
// stays paused and the native play button is hidden and untappable (the video ignores pointer events), so
// show our own "tap to play" button. A tap is a user gesture, which lets play() through.
function startVideo() {
  video.play().then(() => { tapPlay.hidden = true; }).catch(e => {
    if (e && e.name === "NotAllowedError") tapPlay.hidden = false;
  });
}
tapPlay.addEventListener("click", () => { tapPlay.hidden = true; startVideo(); });
video.addEventListener("playing", () => { tapPlay.hidden = true; });

function stopPlayback(keepFrame) {
  if (hls) { hls.destroy(); hls = null; }
  video.pause();
  if (keepFrame) return;   // leave the last picture up while the next channel loads
  video.removeAttribute("src");
  video.load();
}

function play(entry, offsetSec) {
  current = entry;
  renderInfo();
  const token = tuneToken;
  const t0 = performance.now();
  const src = media(`channels/${channel.id}/${entry.videoId}/index.m3u8`);
  // A tiny start offset (the usual case at a boundary) forces a seek right as playback begins, and that
  // seek can leave the playhead frozen with a full buffer. Start from 0 instead; the catch-up check below
  // closes any remaining gap once playback is really running.
  const startAt = offsetSec < 1.5 ? 0 : offsetSec;
  if (hls) { hls.destroy(); hls = null; }
  if (window.Hls && Hls.isSupported()) {
    hls = new Hls({ startPosition: startAt, startFragPrefetch: true });
    hls.loadSource(src);
    hls.attachMedia(video);
    hls.on(Hls.Events.ERROR, (_, data) => { if (data.fatal) skipOnError(entry, token); });
  } else {
    // Safari: native HLS
    video.src = src;
    if (startAt > 0) video.addEventListener("loadedmetadata", () => { video.currentTime = startAt; }, { once: true });
  }
  startVideo();

  // Diagnostics: a timeline of everything that happens during the first seconds of a transition, and a
  // "real playback" metric (currentTime has advanced >= 1 s), since the first `playing` event can fire
  // on a single frame that then stalls.
  const ms = () => Math.round(performance.now() - t0);
  const log = (msg) => console.info(`[tv +${ms()}ms] ${msg}`);
  const cleanups = [];
  const onVideo = (name, fn) => { video.addEventListener(name, fn); cleanups.push(() => video.removeEventListener(name, fn)); };
  const live = () => token === tuneToken && sameEntry(current, entry);
  // Picture is up: drop the "Tuning…" tag right away (leave real error messages alone).
  onVideo("playing", () => { if (live() && statusEl.textContent === "Tuning…") statusEl.textContent = ""; });
  log(`play "${entry.title}" offset=${offsetSec.toFixed(1)}s`);
  for (const ev of ["loadedmetadata", "loadeddata", "canplay", "playing", "waiting", "stalled", "seeking", "seeked"]) {
    onVideo(ev, () => { if (live()) log(`video:${ev} t=${video.currentTime.toFixed(2)} buffered=${bufferedStr()}`); });
  }
  if (hls) {
    hls.on(Hls.Events.FRAG_LOADED, (_, d) => log(`frag loaded sn=${d.frag.sn} start=${d.frag.start.toFixed(1)}`));
    hls.on(Hls.Events.ERROR, (_, d) => log(`hls ${d.fatal ? "FATAL " : ""}${d.type}/${d.details}`));
  }
  function bufferedStr() {
    const b = video.buffered, out = [];
    for (let i = 0; i < b.length; i++) out.push(`${b.start(i).toFixed(1)}-${b.end(i).toFixed(1)}`);
    return out.join(",") || "none";
  }
  // Watchdog: playhead frozen while unpaused with data buffered ahead (seen after a boundary seek).
  // Escalate: nudge forward, then hls.js media-error recovery, then restart this entry from the clock.
  let lastCt = -1, frozenSince = performance.now(), stage = 0;
  const watchdog = setInterval(() => {
    if (!live()) { clearInterval(watchdog); return; }
    const ct = video.currentTime;
    if (ct !== lastCt || video.paused || video.ended) { lastCt = ct; frozenSince = performance.now(); stage = 0; return; }
    const frozenMs = performance.now() - frozenSince;
    if (frozenMs > 1500 && stage === 0) { stage = 1; log(`watchdog: frozen at ${ct.toFixed(2)}, nudging`); video.currentTime = ct + 0.1; }
    else if (frozenMs > 3500 && stage === 1) { stage = 2; log("watchdog: still frozen, recovering media error"); if (hls) hls.recoverMediaError(); }
    else if (frozenMs > 6000 && stage === 2) {
      stage = 3; clearInterval(watchdog);
      const off = Math.max(0, (now() - entry.startMs) / 1000);
      log(`watchdog: restarting at ${off.toFixed(1)}s`);
      if (off < entry.durationSec - 2) play(entry, off);
    }
  }, 500);
  let caughtUp = false, started = false, base = null, samples = 0;
  const sampler = setInterval(() => {
    if (!live() || ++samples > 30) { clearInterval(sampler); cleanups.forEach(f => f()); return; }
    const ct = video.currentTime;
    if (base === null && !video.paused && video.readyState >= 3) base = { ct, ms: ms() };
    if (base && !started && ct - base.ct >= 1) {
      started = true;
      const expected = (now() - entry.startMs) / 1000;
      log(`REAL PLAYBACK started (${ms()} ms), ${(expected - ct).toFixed(1)} s behind the clock`);
    }
    if (!caughtUp && base) {
      caughtUp = true;
      const expected = (now() - entry.startMs) / 1000;
      if (expected - ct > CATCH_UP_THRESHOLD_SEC && expected < entry.durationSec - 2) {
        log(`catch-up seek ${ct.toFixed(1)} -> ${expected.toFixed(1)}`);
        video.currentTime = expected;
      }
    }
    log(`sample t=${ct.toFixed(2)} ready=${video.readyState} paused=${video.paused} buffered=${bufferedStr()}`);
  }, 500);
}

function skipOnError(entry, token) {
  statusEl.textContent = "Playback problem; moving on…";
  const idx = entries.findIndex(e => sameEntry(e, entry));
  const next = entries[idx + 1];
  if (next) setTimeout(() => { if (token === tuneToken) play(next, 0); }, 2000);
}

function tick() {
  if (!channel || !schedule) { updateProgress(); return; }
  const t = Math.max(now(), schedule.epochMs);   // a clock slightly before the epoch counts as the epoch
  const k = schedule.cycleIndexAt(t);
  if (k !== windowCycle) {   // first tick, new cycle, or schedule refreshed
    entries = schedule.window(k);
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
  chanBox.classList.toggle("single", channels.length < 2);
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
  stopPlayback(true);
  localStorage.setItem("channel", target.id);
  if (location.hash !== "#" + target.id) history.replaceState(null, "", "#" + target.id);
  statusEl.textContent = "Tuning…";
  renderInfo();
  updateProgress();   // current is null, so this hides the old channel's bar until the schedule loads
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

document.getElementById("ch-up").addEventListener("click", () => stepChannel(-1));
document.getElementById("ch-down").addEventListener("click", () => stepChannel(1));

document.addEventListener("keydown", e => {
  if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
  if (e.key === "ArrowUp") { e.preventDefault(); stepChannel(-1); }
  else if (e.key === "ArrowDown") { e.preventDefault(); stepChannel(1); }
  else if (e.key === "m" || e.key === "M") toggleMute();
  else if (e.key === "p" || e.key === "P") togglePip();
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

// Viewers can't pause or scrub a live channel: undo any pause the OS or a headset button causes.
video.addEventListener("pause", () => { if (!video.ended && current) video.play().catch(() => {}); });
video.addEventListener("contextmenu", e => e.preventDefault());

// ---- mute control (no volume slider; devices have their own volume buttons) ----
function syncControls() {
  const label = video.muted ? "Unmute" : "Mute";
  muteBtn.setAttribute("aria-label", label);
  muteBtn.title = `${label} (M)`;
  muteBtn.classList.toggle("muted", video.muted);   // bright while muted so new viewers notice it
}

function toggleMute() {
  video.muted = !video.muted;
  if (!video.muted) video.volume = 1;
  video.play();
}

muteBtn.addEventListener("click", toggleMute);

video.addEventListener("volumechange", syncControls);

// ---- picture in picture (Chrome/Edge standard API, Safari presentation mode) ----
const pipBtn = document.getElementById("pip");
const pipStandard = !!(document.pictureInPictureEnabled && video.requestPictureInPicture);
const pipSafari = !!(video.webkitSupportsPresentationMode && video.webkitSupportsPresentationMode("picture-in-picture"));
if (!pipStandard && !pipSafari) document.getElementById("pip-seg").style.display = "none";

function togglePip() {
  if (pipStandard) {
    if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {});
    else video.requestPictureInPicture().catch(() => {});
  } else if (pipSafari) {
    video.webkitSetPresentationMode(video.webkitPresentationMode === "picture-in-picture" ? "inline" : "picture-in-picture");
  }
}
pipBtn.addEventListener("click", togglePip);
syncControls();

// Fullscreen disabled for now (button commented out in index.html). To restore, add the button back,
// re-declare `const fsBtn = document.getElementById("fs");` and uncomment:
// fsBtn.addEventListener("click", () => {
//   const stage = document.getElementById("stage");
//   if (document.fullscreenElement) document.exitFullscreen();
//   else (stage.requestFullscreen || stage.webkitRequestFullscreen || (() => video.webkitEnterFullscreen?.())).call(stage);
// });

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
