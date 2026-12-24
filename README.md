# TV channels from your own video library

A no-login web page that plays always-on "live TV channels" built from a personal library of videos. Everyone watching a channel sees roughly the same thing at roughly the same time, with "now playing" and "up next", channel up/down, mute and picture-in-picture.

It is "fake live": videos are encoded once to HLS and served as static files. The browser works out what is on from the wall clock and a per-channel schedule file, so nothing runs on a server. Hosting is Cloudflare (R2 for media, a static-assets Worker for the page), which costs close to nothing and has no egress fees.

```
source folders --ingest.py--> HLS files --schedule.py--> schedule.json --deploy.sh--> R2 + Worker
                                                                                      ^
                                           browser: clock + schedule.json -> what's playing
```

## How it works

- **Channels and shows:** each source folder is a channel. The first folder inside it is a show; a video directly in the channel folder counts as its own one-video show.
- **Ingest** (`tools/ingest.py`) encodes any video ffmpeg can read to 480p HLS (H.264/AAC, loudness-normalized) and records it in a per-channel catalog. It is incremental: unchanged files are skipped.
- **Schedule** (`tools/schedule.py`) decides how much airtime each show gets (equal by default). The player turns that into a deterministic timeline, so every viewer computes the same thing.
- **Deploy** (`tools/deploy.sh`) uploads media to R2 with rclone and publishes the page with wrangler.

Design details are in [DESIGN.md](DESIGN.md); the Cloudflare runbook is in [DEPLOY.md](DEPLOY.md).

## Requirements

- macOS is what it is built and tested on (ingest uses Apple's VideoToolbox for hardware decode; `--fast` uses its hardware encoder)
- Python 3, `ffmpeg` and `ffprobe` (`brew install ffmpeg`)
- For deploying: `rclone` (`brew install rclone`), Node.js (for `npx wrangler`), and a free Cloudflare account

## Quick start (local)

```bash
# 1. Encode a folder of videos into a channel (sub-folders become shows)
python3 tools/ingest.py ~/Videos/MyChannel            # or: "name=~/Videos/some-folder"

# 2. Generate each channel's schedule
python3 tools/schedule.py

# 3. Serve the page and open http://localhost:8000
python3 -m http.server 8000 --directory public
```

Useful ingest options: `--fast` (Apple hardware encoder), `--preset medium` (slower, smaller files), `--prune` (drop entries for deleted sources). Re-run steps 1 and 2 whenever the library changes. Encoded output goes to `public/channels/` and is not committed.

## Deploy to Cloudflare

1. Create an R2 bucket and an API token, and a Worker for the site (full steps in [DEPLOY.md](DEPLOY.md)).
2. Put your settings in `~/.tv-app-env` (outside the repo, `chmod 600`):

   ```bash
   export R2_ACCOUNT_ID=...
   export R2_BUCKET=tv-media
   export R2_ACCESS_KEY_ID=...
   export R2_SECRET_ACCESS_KEY=...
   export MEDIA_BASE=https://<your media address>
   export WORKER_NAME=<site worker name>
   export SITE_ORIGIN=https://<your site address>
   ```

3. Deploy:

   ```bash
   tools/deploy.sh cors     # once: allow the site to load media from the bucket
   tools/deploy.sh media    # upload video, playlists, schedules (--dry-run to preview)
   tools/deploy.sh site     # publish the page
   ```

`tools/deploy.sh prune` lists (and with `--yes` deletes) media in R2 that no longer exists locally.

## Layout

| Path | What it is |
|---|---|
| `public/` | The site: `index.html`, `player.js`, `config.js`, `_headers`, `robots.txt` |
| `public/channels/` | Generated media, catalogs and schedules (git-ignored) |
| `tools/ingest.py` | Encode videos to HLS and update catalogs |
| `tools/schedule.py` | Generate per-channel schedules |
| `tools/deploy.sh` | Upload media, publish the site, CORS, prune |
| `tools/check-cache.sh` | Check media headers and CDN caching |

## Access and rights

The page and media are readable by anyone with the addresses; `noindex` only keeps search engines away. If your videos are not cleared for public distribution, keep the addresses private or put Cloudflare Access in front (see DESIGN.md, section 6).
