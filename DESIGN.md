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
 [source videos]
       |  ffmpeg (offline, your machine)
       v
 [HLS: videos/<id>/index.m3u8 + segments] ----upload----> [Cloudflare R2 + CDN]
 [catalog.json]  --> schedule generator --> [schedule.json] --upload--> R2
                                                                 |
 [Cloudflare Pages: index.html, player.js (hls.js)]              |
        ^                                                        |
        +------------------- browser fetches schedule + segments +
```

Nothing server-side runs besides serving static files. The only compute is two offline jobs: ingest/encode and schedule generation.

### 4.1 Ingest pipeline (offline)

- Input: any format ffmpeg can read.
- Output per video: HLS (H.264 video, AAC audio), 2-4 s segments, `videos/<id>/index.m3u8`.
- Renditions: 480p only to start (single rendition, no adaptive ladder). Add 720p and a master playlist later if needed.
- Normalize loudness and frame rate where practical so the channel does not jump in volume between videos.
- Record per video in `catalog.json`: `id`, `title`, `durationSec`, `addedAt`, optional `tags`.
- Upload to R2 (rclone or `wrangler r2`). Segments are immutable, so they get long cache TTLs.
- Removing a video: delete its folder in R2, drop it from `catalog.json`, regenerate the schedule.

### 4.2 Schedule generator (offline)

Reads `catalog.json` and writes `schedule.json`. v1 strategy is shuffle with no repeats until every video has played once, then reshuffle.

Schedule format (explicit entries, so curation is just a different generator or hand edits):

```json
{
  "generatedAt": "2026-12-21T00:00:00Z",
  "entries": [
    { "videoId": "abc123", "title": "Example", "start": "2026-12-21T00:00:00Z", "durationSec": 1830 }
  ]
}
```

- Entries are back to back; `start[n+1] = start[n] + durationSec[n]`.
- The schedule must always extend into the future. Generate a long window (about 30 days) and regenerate on a cron or manually before it runs out. Fallback if the schedule is exhausted: the player loops from the beginning using `now mod totalDuration`, so the channel never goes dark.
- Future curation: entries with fixed `start` times (for example a "movie night at 20:00"), with the shuffler filling the gaps.

### 4.3 Player (browser)

Static page using `hls.js` (native HLS on Safari).

1. Fetch `schedule.json` (short cache TTL).
2. Determine current time. Prefer the `Date` response header of the schedule fetch over `Date.now()` to protect against wrong client clocks; keep an offset.
3. Find the entry where `start <= now < start + durationSec`; offset = `now - start`.
4. Load `videos/<id>/index.m3u8`, seek to offset, start playing muted.
5. On video end, or when the clock crosses the next entry's `start`, load the next entry. Preload the next manifest shortly before the boundary to keep the gap small.
6. Every 30-60 s, compare `video.currentTime` to the clock-derived position; seek if off by more than about 5-10 s.
7. UI: current title, progress, and the next few entries from the schedule; an unmute button; handle autoplay rejection gracefully.

Failure handling: if a video fails to load, skip to the next entry and retry with backoff. If the schedule fetch fails, keep playing from the last known schedule.

### 4.4 Hosting

- **R2** bucket on a custom domain for `videos/*`, `schedule.json`, `catalog.json`. R2 has no egress fees.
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

- **Schedule exhaustion:** mitigated by long windows, a cron, and loop fallback.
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
