# TV Channel App: Design Doc

Status: Draft v1
Date: 2026-12-21

## 1. Summary

A public, no-auth web page that plays an always-on "live TV channel" built from a personal library of videos in assorted formats. Viewers see roughly the same thing at roughly the same time. The system is "fake live": videos are pre-encoded to HLS and served as static files, and the browser decides what is playing from the wall clock and a schedule file. There is no server process running 24/7.

## 2. Goals and non-goals

**Goals**
- Cheap to run: near-zero compute, no egress fees.
- Simple to operate: static hosting plus an offline ingest/scheduling script.
- Channel feel: approximate sync between viewers, "now playing" and "up next".
- Schedule format that supports hand-curated time slots later without player changes.

**Non-goals (v1)**
- True live ingest, DVR, chat, accounts, or authentication.
- Seamless (gapless) transitions between videos.
- Strict frame-level sync between viewers.
- Search-engine discoverability.

## 3. Decisions

| Topic | Decision |
|---|---|
| Library size | Medium: 20-200 hours (about 10-90 GB encoded at 480p, about 1 Mbps) |
| Sync | Approximate; drift of several seconds tolerated |
| Ordering | Shuffle for now; schedule is an explicit list so curated slots can come later |
| Transitions | A brief gap between videos is acceptable (client-side scheduling, hls.js) |
| UI | Video player plus "now playing" and "up next" |
| Rights | Personal use for now: unlisted, `noindex`, easy per-video removal |
| Audio | Muted autoplay with an unmute button |
| Hosting | Cloudflare: R2 (storage), Pages (static site) |

## 4. Architecture

```
 [source folders, one per channel; sub-folders = shows]
       |  ffmpeg (offline, your machine)
       v
 [HLS: channels/<ch>/<folders>/<video>/index.m3u8 + segments] --upload--> [Cloudflare R2 + CDN]
 [channels/<ch>/catalog.json] --> schedule generator --> [channels/<ch>/schedule.json] --upload--> R2
 [channels.json]  (index of channels)
                                                                 |
 [Cloudflare Pages: index.html, player.js (hls.js)]              |
        ^                                                        |
        +------------------- browser fetches schedule + segments +
```

Nothing server-side runs besides serving static files. The only compute is two offline jobs: ingest/encode and schedule generation.

### 4.0 Channels and shows

A channel is a source folder. `tools/ingest.py ~/tv/news "movies=~/tv/films"` recurses through each folder (by video file extension, skipping hidden files) and mirrors its structure into the output. The first folder inside a channel is a **show**; files directly in the channel folder have no show. Deeper folders are preserved in the path and catalog (meaning TBD, for example seasons).

```
source:  News Net/Morning Show/Ep 1.mkv   ->  channels/news-net/morning-show/ep-1/index.m3u8
         News Net/standalone.mov          ->  channels/news-net/standalone/index.m3u8
```

- Folder and file names are slugged for URLs; original names are kept in the catalog for display. If two sources slug to the same id, a short hash of the source path is appended.
- Each channel has its own catalog and its own independent schedule. `channels.json` indexes them (id, display name, video count, total duration).
- Ingest is incremental: sources are matched by relative path, size and mtime. Missing sources are reported, and removed with `--prune`.
- Removing a channel is deleting its `channels/<ch>/` prefix and re-running ingest to rebuild `channels.json`.

### 4.1 Ingest pipeline (offline)

- Input: any format ffmpeg can read.
- Output per video: HLS (H.264 video, AAC audio), 2-4 s segments, `channels/<ch>/<path>/index.m3u8`.
- Renditions: 480p only to start (single rendition, no adaptive ladder). Add 720p and a master playlist later if needed.
- Normalize loudness and frame rate where practical so the channel does not jump in volume between videos.
- Record per video in `channels/<ch>/catalog.json`: `id`, `title`, `show`, `path`, `source`, `size`, `mtime`, `durationSec`.
- Upload to R2 (rclone or `wrangler r2`). Segments are immutable, so they get long cache TTLs.
- Removing a video: delete its folder in R2, drop it from `catalog.json`, regenerate the schedule.

### 4.2 Schedule (one looping cycle per channel)

`tools/schedule.py` reads each channel's `catalog.json` and writes `channels/<ch>/schedule.json` (or `--channel ID` for one). The file is a single cycle, not a timeline:

```json
{
  "generatedAt": "2026-12-21T00:00:00Z",
  "epoch": "2026-01-01T00:00:00Z",
  "videos": [
    { "videoId": "morning-show/ep-1", "title": "Ep 1", "show": "Morning Show", "durationSec": 1830 }
  ]
}
```

The client turns this into a timeline:

- `cycleMs` = sum of all durations. Cycle `k = floor((now - epoch) / cycleMs)`; the position inside the cycle picks the video and the offset.
- **Per-cycle reshuffle:** each cycle plays every video once, in an order from a seeded shuffle (FNV-1a hash of the channel id + cycle number feeding a mulberry32 PRNG, then Fisher-Yates). Every viewer computes the same order, with no server involvement. Videos are sorted by id first, so file order does not matter. The first video of a cycle is swapped with the second if it equals the last video of the previous cycle (no back-to-back repeats; with two videos they simply alternate).
- The file never expires and only needs regenerating when the library changes. Adding or removing videos changes `cycleMs`, so "now playing" jumps for everyone once; `epoch` is kept stable across regenerations.
- **Stability warning:** the shuffle algorithm is part of the contract. Changing it reshuffles what every viewer sees, so treat it as versioned.
- **Future curation:** fixed time slots (for example "movie night at 20:00") can be added as explicit entries that override the loop for their window.

### 4.3 Player (browser)

Static page using `hls.js` (native HLS on Safari).

0. Fetch `channels.json`; pick the channel from the URL hash (`#news-net`), else the last one used (localStorage), else the first. Switching channels (buttons, or up/down arrow keys) fetches that channel's schedule and re-tunes; the hash and localStorage update.
1. Fetch `channels/<ch>/schedule.json` (short cache TTL).
2. Determine current time. Prefer the `Date` response header of the schedule fetch over `Date.now()` to protect against wrong client clocks; keep an offset.
3. Build the concrete entries for the current cycle and the next from the cycle schedule (section 4.2), find the one where `start <= now < end`; offset = `now - start`. Rebuild when the cycle number changes.
4. Load `channels/<ch>/<videoId>/index.m3u8`, seek to offset, start playing muted.
5. On video end, or when the clock crosses the next entry's `start`, load the next entry. Preload the next manifest shortly before the boundary to keep the gap small.
6. Every 30-60 s, compare `video.currentTime` to the clock-derived position; seek if off by more than about 5-10 s.
7. UI: current title, progress, and the next few entries from the schedule; an unmute button; handle autoplay rejection gracefully.

Failure handling: if a video fails to load, skip to the next entry and retry with backoff. If the schedule fetch fails, keep playing from the last known schedule.

### 4.4 Hosting

- **R2** bucket on a custom domain for `channels/*` and `channels.json`. R2 has no egress fees.
- **Pages** for the static site. It can share the domain, with R2 on a subdomain or path.
- CORS on the R2 bucket for the site origin.
- Cache: segments `max-age` long and immutable; manifests moderate; `schedule.json` short (for example 60 s).

## 5. Cost estimate

- Storage: about $0.015 per GB-month on R2. At 480p (about 0.45 GB per hour), 200 hours is about 90 GB, or about $1.35 per month.
- Egress: $0 on R2. For reference, a 1 Mbps 480p stream is about 0.45 GB per viewer-hour, which would matter only on a paid-egress provider.
- Compute: none beyond free-tier Pages. Request volume is the thing to watch against R2 free-tier operation counts; longer segments and CDN caching keep it low.
- Encode time: a one-time local cost.

## 6. Privacy, rights and access

- Content may not be cleared for public distribution, so treat this as personal use:
  - `<meta name="robots" content="noindex">` and a `robots.txt` that disallows crawling.
  - Do not link the URL publicly.
- Make takedown trivial: one command removes a video from R2 and the catalog and regenerates the schedule.
- If access ever needs limiting, put Cloudflare Access in front of the site and bucket domain. No app changes needed.

## 7. Risks and open items

- **Library changes shift the schedule:** adding or removing videos changes the cycle length, so what is on now jumps once for everyone.
- **Client clock skew:** mitigated by using the server `Date` header.
- **Gap between videos:** accepted for v1; preloading reduces it.
- **Mobile autoplay and background behavior:** muted autoplay works on most browsers, but iOS has quirks (`playsinline` required).
- **Mixed source quality:** the ingest script should flag odd aspect ratios, very low resolutions, and missing audio.
- **R2 operation limits:** monitor if traffic grows.

## 8. Future work

- Seamless transitions: a Cloudflare Worker that emits a rolling live-style HLS manifest with `#EXT-X-DISCONTINUITY` between videos (works as a normal live stream, native on Safari).
- Curated schedule: fixed time slots, categories, dayparting.
- Bumpers and idents between videos to give a TV feel and hide transitions.
- Full TV-guide view.
- Captions (WebVTT), multiple audio tracks.
- Access control via Cloudflare Access.
- Basic analytics (concurrent viewers) if wanted.

## 9. Milestones

1. **Local prototype:** ingest script for 2-3 videos, generate `schedule.json`, player page served locally. Validate clock-derived seeking and transitions.
2. **Cloud deploy:** R2 bucket, Pages site, custom domain, cache headers, CORS.
3. **Full ingest:** encode the whole library; schedule cron; now-playing/up-next UI polish.
4. **Hardening:** error handling, drift correction, iOS testing, takedown workflow.
