# TV Channel App: Design Doc

Status: v1 deployed on a custom domain (site: static-assets Worker; media: R2 behind its own hostname)
Updated: 2026-12-23

## 1. Summary

A no-login web page that plays always-on "live TV channels" built from a personal library of videos in assorted formats. Viewers of a channel see roughly the same thing at roughly the same time. The system is "fake live": videos are pre-encoded to HLS and served as static files, and the browser decides what is playing from the wall clock and a per-channel schedule file. There is no server process running 24/7.

Setup overview: `README.md`. Runbook for deploying and operating it: `DEPLOY.md`.

## 2. Goals and non-goals

**Goals**
- Cheap to run: near-zero compute, no egress fees.
- Simple to operate: static hosting plus offline ingest/scheduling/deploy scripts.
- Channel feel: multiple channels, approximate sync between viewers, "now playing" and "up next".
- A folder-per-channel library layout where sub-folders become "shows" later.
- A schedule format that supports hand-curated time slots later without player changes.

**Non-goals (v1)**
- True live ingest, DVR, chat, accounts, or authentication.
- Seamless (gapless) transitions between videos.
- Strict frame-level sync between viewers.
- Search-engine discoverability.

## 3. Decisions

| Topic | Decision |
|---|---|
| Library size | Medium: 20-200 hours. Measured: about 0.47 GB per hour at 480p |
| Channels | One per source folder; first sub-folder inside a channel = show |
| Sync | Approximate; drift of several seconds tolerated |
| Schedule | Per-show airtime shares set offline (equal by default); each show has its own deck of episodes; the browser computes the timeline from a seeded shuffle |
| Transitions | A brief gap between videos is acceptable (client-side scheduling, hls.js) |
| UI | Video with a progress bar, and a side panel (below the video on narrow screens): channel name, mute, channel up/down and picture-in-picture buttons (keys: up/down arrows, `M`, `P`), "now playing" (show name over episode title) and a three-item "up next" list. Long titles wrap |
| Video format | 480p only, single rendition |
| Audio | Muted autoplay with an unmute button; no volume slider (devices have their own volume buttons) |
| Hosting | Cloudflare: R2 (media) + a Worker with static assets (site), each on its own subdomain of a domain whose DNS is on Cloudflare |
| Access | Public to anyone with the links; `noindex` only (see section 6) |

## 4. Architecture

```
 [source folders, one per channel; sub-folders = shows]
       |  tools/ingest.py (ffmpeg, offline, your machine)
       v
 [public/channels/<ch>/<folders>/<video>/index.m3u8 + segments]
 [public/channels/<ch>/catalog.json]  (local only)
 [public/channels.json]
       |  tools/schedule.py            -> [public/channels/<ch>/schedule.json]
       |  tools/deploy.sh media        (rclone)
       v
 [R2 bucket, public via its custom hostname] <-------- media (segments, playlists, schedules, channels.json)
                                                      ^
 [Worker with static assets: index.html, player.js, config.js]
       ^  tools/deploy.sh site (wrangler)            |
       +--------- browser loads the page, then fetches media from MEDIA_BASE
```

Nothing server-side runs besides Cloudflare serving static files. The only compute is the offline jobs: ingest/encode, schedule generation, and deploy.

### 4.0 Channels and shows

A channel is a source folder. `tools/ingest.py ~/tv/news "movies=~/tv/films"` recurses through each folder (by video file extension, skipping hidden files) and mirrors its structure into the output. The first folder inside a channel is a **show**; files directly in the channel folder have no show. Deeper folders are preserved in the path and catalog (meaning TBD, for example seasons).

```
source:  News Net/Morning Show/Ep 1.mkv   ->  channels/news-net/morning-show/ep-1/index.m3u8
         News Net/standalone.mov          ->  channels/news-net/standalone/index.m3u8
```

- Folder and file names are slugged for URLs; original names are kept in the catalog for display. If two sources slug to the same id, a short hash of the source path is appended.
- Each channel has its own catalog and its own independent schedule. `channels.json` indexes them (id, display name, video count, total duration) and is rewritten after every finished video, so a long ingest is usable while it runs.
- Ingest is incremental: sources are matched by relative path, size and mtime. Missing sources are reported, and removed with `--prune`.
- Removing a channel is deleting its `channels/<ch>/` prefix and re-running ingest to rebuild `channels.json`.

### 4.1 Ingest pipeline (offline)

- Input: any format ffmpeg can read.
- Output per video: HLS VOD (H.264 main profile, AAC stereo, 4 s target segments, keyframe every 2 s), `channels/<ch>/<path>/index.m3u8`.
- Renditions: 480p only (single rendition, no adaptive ladder). Add 720p and a master playlist later if needed.
- Encoders: libx264 (default, about 900 kbps, `--preset faster` by default; `--preset medium` makes files about 10% smaller at the same quality but is slower) or `--fast` for Apple's hardware encoder (h264_videotoolbox, about 1000 kbps, faster, slightly less efficient; `--preset` is ignored).
- Decoding uses VideoToolbox hardware decode for every encode (ffmpeg falls back to software for codecs it cannot handle). This is the biggest single speedup for HEVC sources.
- `--jobs N` encodes N files at once, but ffmpeg already uses every core (or the single hardware encoder), so more than 1 is usually no faster.
- Measured on an M1 with a 1080p 10-bit HEVC episode: 2.2x realtime with software decode, `medium` and 5.1 loudnorm; 4.7x with the current defaults. Easier sources (480p, H.264) encode faster. The source drive was not a bottleneck (a USB drive at about 32 MB/s against under 1 MB/s needed).
- Audio is downmixed to stereo first, then loudness-normalized (loudnorm), so the channel does not jump in volume between videos. Downmixing first makes loudnorm about 2x faster than running it on 5.1.
- Subtitle and data streams are dropped (`-sn -dn`); see Future work.
- Logging: timestamped lines, a `[n/total]` counter per video (total = files that need encoding), and total elapsed time at the end. Ingest refuses a source folder that overlaps the output folder.
- Record per video in `channels/<ch>/catalog.json`: `id`, `title`, `show`, `path`, `source`, `size`, `mtime`, `durationSec`.
- `catalog.json` is local bookkeeping: it holds source file paths and is never uploaded.

### 4.2 Schedule (fair rotation across shows)

`tools/schedule.py` reads each channel's `catalog.json` and writes `channels/<ch>/schedule.json` (or `--channel ID` for one). It decides **how much airtime each show gets** and prints a report per show (episodes, slots per cycle, airtime share, plays per episode per day, days to air the whole run). The file is not a timeline; the player builds the timeline from it:

```json
{
  "version": 2,
  "generatedAt": "2026-12-22T14:20:00Z",
  "epoch": "2026-12-22T13:00:00Z",
  "strategy": "equal",
  "settings": { "maxShare": 0.15, "cycleHours": 24 },
  "shows": [
    { "id": "peep-show-2003", "name": "Peep Show (2003)", "slots": 6,
      "videos": [ { "videoId": "peep-show-2003/season-1/ep-1", "title": "Ep 1", "durationSec": 1450 } ] }
  ]
}
```

- **Shows:** the first folder inside a channel. Each video outside any show folder (in the channel root) is its own one-video show (id `_solo/<video id>`), so it gets as much airtime as a whole show folder.
- **Strategy (`--strategy`):** `equal` (default: every show gets the same airtime), `sqrt` (share grows with the square root of the show's size), `cap` (proportional, but no show above `--max-share`), `proportional` (the old behavior: every episode once per loop, so big shows dominate). `--max-share` (default 15%) is also a ceiling for the other strategies, but never below an equal split.
- **Slots:** `slots` = how many of the show's episodes air per cycle, chosen so airtime matches the target share over `--cycle-hours` (default 24, so a cycle is about a day). A channel with a single show just plays each episode once per cycle.
- **Epoch:** the epoch is kept when a regeneration changes nothing, so re-running is safe. If the library or settings changed it moves to the top of the previous hour, and viewers see a one-time jump.

The client turns this into a timeline (`createTimeline` in `player.js`):

- **Decks:** each show has its own deck: a seeded shuffle (FNV-1a hash of channel + show + pass number feeding a mulberry32 PRNG, then Fisher-Yates) of its episodes. A show's next episode comes off its deck; the deck reshuffles only after every episode has aired, so no episode repeats before the show's whole run has aired (one- and two-episode shows simply alternate). The same episode is never played twice in a row across a reshuffle.
- **Interleaving:** within a cycle the shows' slots are spread evenly using smooth weighted round-robin (ties broken by a per-cycle seeded order). The same show never airs twice in a row when there is more than one show, including across the cycle boundary.
- **Cycles:** cycle `k` starts where cycle `k-1` ended. Their lengths vary slightly with which episodes come up, so the player builds cycles in order from the epoch and caches them (cost is negligible: about 90 ms to jump five years ahead).
- Every viewer computes the same thing from the same file, with no server involvement.
- **Stability warning:** the shuffle, interleave and deck algorithms are part of the contract. Changing them changes what every viewer sees, so treat it as versioned (`version` in the file). Older flat schedules still load, as a single show.
- **Future curation:** per-show weights, in-order playback for shows meant to be watched sequentially, and fixed time slots (for example "movie night at 20:00") can be added as settings or explicit entries.

Equal airtime has a price: small shows repeat more often. On the first library (10 shows, 139 episodes) it gave each show about 10% of the day, and a one-film show airs about three times a day, against a nine-day run for the largest show. Root videos make this stronger: in a channel of 21 root videos plus one 26-video show (EMTV), each root video gets about 4.5% of the day and plays 6 to 30 times a day, and a very short clip can play over a hundred times. Use `--strategy cap` (or `sqrt`) for a gentler rebalancing, or put root videos into folders so they share a show.

### 4.3 Player (browser)

Static page (`index.html`, `player.js`, `config.js`) using `hls.js` from a CDN (native HLS on Safari).

1. Learn the server's time with a HEAD request to the page's own origin (the `Date` header) and keep an offset from the local clock. This avoids wrong client clocks, and works even though media is on another origin (reading `Date` from a cross-origin response would need CORS to expose it).
2. Fetch `channels.json` from `MEDIA_BASE`; pick the channel from the URL hash (`#news-net`), else the last one used (localStorage), else the first. Switching channels (buttons, or up/down arrow keys) fetches that channel's schedule and re-tunes; stale in-flight work is discarded. Arrow keys are ignored while the volume slider has focus.
3. Fetch `channels/<ch>/schedule.json`, build the concrete entries for the current cycle and the next (section 4.2), find the one where `start <= now < end`; offset = `now - start`. Rebuild when the cycle number changes or the schedule is refreshed (every 10 minutes).
4. Load `channels/<ch>/<videoId>/index.m3u8`, seek to the offset, start playing muted.
5. About 30 seconds before the next entry starts, prefetch its playlist and first three segments (a warm-up that lands in the browser cache and Cloudflare's edge cache). When the clock crosses the next entry's start, load it; the load is then mostly cache hits. Once the first frame plays, the player logs the time taken and how far behind the clock it started, and if it is more than 2 seconds behind it seeks forward to match the clock. Remaining gap is the hls.js start-up, around a second when warm; a second hidden video element swapped in at the boundary would remove it (future work).
6. Every 30 s, compare `video.currentTime` to the clock-derived position; seek if off by more than 8 s.
7. UI: a thin progress bar under the video (computed from the shared clock, so it matches the schedule even while buffering; the empty track stays visible while tuning), and a side panel with the channel name, a status tag ("Tuning..."), mute, channel up/down and picture-in-picture buttons, "now playing" (show name over episode title; a title that already contains the show name stands alone) and the next three entries as "up next". Long titles wrap. In the side-by-side layout (wider than 1260 px) the Now Playing block has a fixed size and Up Next reserves room for three single-line rows and grows downward when titles wrap, without moving the video or anything above it; the video and panel stay vertically centered. There is no volume slider and no fullscreen button (the video is meant to stay on the page).

`MEDIA_BASE` (from `config.js`) is where `channels.json`, schedules and segments are fetched from; empty means the same origin, which is how local development works.

Failure handling: if a video fails to load, skip to the next entry after 2 s. If a schedule refresh fails, keep playing from the last known schedule.

### 4.4 Hosting and deployment

- **R2** bucket, public through a custom hostname (`tv-media.<domain>`), so it is served through Cloudflare's CDN. The rate-limited `r2.dev` development address is disabled. R2 has no egress fees. CORS allows the site origin and `http://localhost:8000`.
- **Domain:** the domain's DNS was moved to Cloudflare (needed for Worker and R2 custom domains). Existing records (website, mail, verification) were copied as DNS-only, and DNSSEC was turned off before the nameserver switch. Hostnames are one level under the domain, because the free certificate covers one level. Details in `DEPLOY.md` section 6.
- **Site:** a Worker with static assets (Cloudflare's current replacement for Pages), published by `wrangler deploy` with `dist/` as the assets. `config.js` is generated at deploy time with `MEDIA_BASE`.
- **`tools/deploy.sh`** reads settings from `~/.tv-app-env` (outside the repo): `media` uploads to R2 with rclone, `site` publishes the Worker, `cors` applies the bucket CORS rule from `SITE_ORIGIN`. Details in `DEPLOY.md`.
  - Upload order is segments, playlists, schedules, then `channels.json`, so nothing ever points at a missing file.
  - Cache-Control: segments 30 days, playlists 1 hour, `schedule.json` and `channels.json` 60 s. Content types are set explicitly (`video/mp2t`, `application/vnd.apple.mpegurl`).
  - wrangler is always run from an empty scratch folder. Run from the repo, recent versions auto-detect the directory as a project and start scanning `public/channels`. `site` also refuses to publish if `dist/` contains a `channels` folder or a file over 2 MB.

## 5. Cost estimate

- Storage: about $0.015 per GB-month on R2 beyond the 10 GB free tier. Measured about 0.47 GB per hour of video at 480p, so 200 hours is about 94 GB, or about $1.40 per month.
- Egress: $0 on R2. For reference, a 480p stream is about 0.45 GB per viewer-hour, which would matter only on a paid-egress provider.
- Operations: each viewer fetches a segment every few seconds, so read operations scale with viewing hours. They are well inside R2's free tier for personal-scale viewing; watch them if traffic grows.
- Compute: none beyond the free tier of the static-assets Worker (static asset requests are free).
- Encode time: a one-time local cost. At the 4.7x realtime measured on 1080p HEVC with the current defaults, 200 hours of video takes about 43 hours on an M1; 480p or H.264 sources are faster.

## 6. Privacy, rights and access

- **Current state:** the site (`tv.<domain>`) and the media hostname are readable by anyone who has the addresses. Only `noindex` protection exists (meta tag, `X-Robots-Tag` header, `robots.txt`), which keeps search engines away but is not access control. Unlisted URLs are the only barrier.
- Content may not be cleared for public distribution. This is an accepted risk for a personal project; keep the addresses private, and keep the bucket free of anything non-shareable (the whole bucket is public).
- The `workers.dev` route and Preview URLs of the Worker should be turned off once the custom domain is confirmed working; they serve only the page and cannot load media (CORS allows only the custom origin).
- Takedown: delete the video's prefix in R2, run `ingest.py --prune`, re-run `schedule.py` and `deploy.sh media`. Cached copies (up to 30 days for segments) may linger until purged.
- To restrict viewing later: put Cloudflare Access in front of the site hostname and serve media through the same Worker on one hostname (R2 bound to it), removing the public bucket address. This is not built yet.

## 7. Risks and open items

- **CDN caching needs a Cache Rule:** Cloudflare does not cache `.ts`/`.m3u8` by default. A rule on the media hostname (eligible for cache, honor origin Cache-Control) is in place and verified with `tools/check-cache.sh` (`MISS` then `HIT`). Without it every segment request goes to R2.
- **Shared DNS zone:** the domain also carries a website and email, so DNS changes there have wider impact than for this app alone; keep the existing records intact.
- **Public access to licensed content:** see section 6.
- **Library changes shift the schedule:** changing the library or the fairness settings moves the epoch, so what is on now jumps once for everyone.
- **Equal airtime repeats small shows often:** a one-episode show (including every video in a channel root) airs several times a day, and a very short clip far more. `--strategy cap` or `sqrt` soften it, as does putting root videos into folders; per-show weights would give finer control.
- **No captions yet:** subtitle streams are dropped at ingest, so sources with subtitles play without them.
- **Stale caches after re-encode:** re-encoded videos keep their segment names; edge and browser caches can serve old segments for up to 30 days unless purged.
- **Mid-ingest uploads:** uploading while ingest runs is safe (re-runs only add files) but can leave orphaned segments of videos that were in progress.
- **Gap between videos:** cold starts took 5-10 s (new hls.js instance, playlist and first segments fetched one after another from an uncached origin). Mitigated by the warm-up prefetch and catch-up seek; measure with the `[tv]` console log and consider a standby video element if it is still too long.
- **Mobile autoplay and background behavior:** muted autoplay works on most browsers, but iOS has quirks (`playsinline` is set). When a browser refuses autoplay anyway (iOS Low Power Mode), the player shows its own "tap to play" button over the video, because the native play button is hidden and the video ignores taps.
- **Third-party script:** `hls.js` is loaded from a public CDN; vendoring it would remove that dependency.
- **Mixed source quality:** ingest warns on missing audio, but does not yet flag odd aspect ratios or very low resolutions. Frame rate is forced to 30 fps, which duplicates frames for 24/25 fps sources.

## 8. Future work

- Access control: Cloudflare Access plus a Worker serving media on the same hostname.
- Seamless transitions: a Worker that emits a rolling live-style HLS manifest with `#EXT-X-DISCONTINUITY` between videos (works as a normal live stream, native on Safari).
- Curated schedule: fixed time slots, show-based scheduling, categories, dayparting.
- Bumpers and idents between videos to give a TV feel and hide transitions.
- Full TV-guide view; fading overlay and controls after inactivity.
- Cap frame rate at the source rate (max 30) instead of forcing 30.
- Per-show airtime weights and a minimum duration or play cap for very short clips; a `tools/rename-show` helper (today a show is renamed by editing `show` in `catalog.json`, re-running `schedule.py` and `deploy.sh media`; no re-encode).
- Captions: ingest currently drops subtitles (`-sn`). Plan: extract each text subtitle track (not image formats like PGS) to a single `<video-id>/subs.vtt` per video instead of HLS segments, add `*.vtt` to `deploy.sh` media/prune, and add a `<track>` element plus a CC button in the player (the browser syncs it to the playback position, so mid-video joins work).
- Multiple audio tracks, a 720p rendition.
- Vendor `hls.js`; basic analytics (concurrent viewers) if wanted.

## 9. Milestones

1. **Local prototype:** done. Ingest, schedule, and player served locally.
2. **Multi-channel:** done. Folder-per-channel ingest with shows, per-channel looping schedules, channel switching.
3. **Cloud deploy:** done. R2 bucket with CORS, public dev address, static-assets Worker, deploy script and runbook.
4. **Full ingest:** in progress. Encode the whole library; re-run `schedule.py` and `deploy.sh media` as batches finish.
5. **Custom domain:** done. DNS moved to Cloudflare, site and media on their own hostnames, `r2.dev` disabled.
6. **Hardening and access:** CDN caching confirmed and `workers.dev`/Preview URLs turned off (done); access control decision, iOS testing, and a takedown workflow check remain.
