# Deploying to Cloudflare (R2 + a static-assets Worker)

Media (HLS segments, playlists, schedules) lives in an **R2** bucket; the player page is a small static site published as a **Worker with static assets** (Cloudflare has merged Pages into Workers; the dashboard's "Create" flow now makes these). The page loads media cross-origin from `MEDIA_BASE` (see `public/config.js`).

This runbook starts with no domain: the bucket is served from its free `r2.dev` address and the site from `workers.dev`. Both are fine for trying it out. A custom domain comes later (section 6).

> Access: with this setup anyone who has the link can stream everything. `noindex` only keeps search engines away. If any content is licensed, keep the URLs private or put Cloudflare Access in front before sharing.

## 1. One-time setup

1. Create a Cloudflare account (free) and install the tools:
   ```
   brew install rclone
   npm i -g wrangler        # or use npx; deploy.sh uses npx
   wrangler login
   ```
2. **R2 bucket:** Dashboard, R2, Create bucket (for example `tv-media`), or `wrangler r2 bucket create tv-media`.
3. **R2 API token:** R2, Manage API tokens, Create token. Permission "Object Read & Write", scoped to that bucket. Note the Access Key ID and Secret. Your Account ID is on the R2 overview page.
4. **Site Worker (dashboard):** Workers & Pages, Create, upload static assets, any name (a random name like `quiet-river-123` is fine). Note its address, `https://<name>.<your-subdomain>.workers.dev`. The first part is the Worker name (`WORKER_NAME`); the whole address is `SITE_ORIGIN`.
   - Don't run `wrangler pages project create` (or any wrangler command that creates a project) from this repo: recent wrangler versions treat the current directory as a project and start scanning it, which would include `public/channels` (all the media). `deploy.sh` always runs wrangler from an empty scratch folder for this reason.
5. **Public bucket address:** `wrangler r2 bucket dev-url enable tv-media` (or dashboard: bucket, Settings, Public Development URL). You get `https://pub-<id>.r2.dev`.
   - r2.dev is for development: it is rate-limited and not meant for production traffic. Fine for a few viewers; use a custom domain (section 6) before sharing widely.
6. **CORS** so the page can load media from the bucket's other origin: `tools/deploy.sh cors` (after section 2 is filled in). It allows `SITE_ORIGIN` and `http://localhost:8000` (for testing the local page against the real bucket).

## 2. Settings (kept outside the repo)

Put the settings in `~/.tv-app-env` and make it private (`chmod 600 ~/.tv-app-env`):

```
export R2_ACCOUNT_ID=...
export R2_BUCKET=tv-media
export R2_ACCESS_KEY_ID=...
export R2_SECRET_ACCESS_KEY=...
export MEDIA_BASE=https://pub-<id>.r2.dev
export WORKER_NAME=<name>
export SITE_ORIGIN=https://<name>.<your-subdomain>.workers.dev
```

`tools/deploy.sh` loads this file automatically (use `TV_APP_ENV=/other/path` to point elsewhere). Variables already set in your shell win over the file, and the script warns if the file is readable by other users. Your site address and bucket address live only in this file, not in the repo.

## 3. Deploy

```
tools/deploy.sh cors               # once: bucket CORS rule
tools/deploy.sh media --dry-run    # see what would upload
tools/deploy.sh media              # upload media to R2
tools/deploy.sh site               # build dist/ and publish the site Worker
```
`tools/deploy.sh all` does media and site.

What `media` uploads, and in what order (so nothing ever points at a missing file):
1. `*.ts` segments: `Cache-Control: max-age=30d`, `Content-Type: video/mp2t`
2. `*.m3u8` playlists: 1 hour, `application/vnd.apple.mpegurl`
3. `schedule.json` per channel: 60 s
4. `channels.json`: 60 s

`catalog.json` is never uploaded (it contains local source paths). Uploads only add or overwrite; nothing is deleted from the bucket.

`site` builds a small `dist/` (page, player, `_headers`, and a generated `config.js` holding `MEDIA_BASE`) and refuses to publish if `dist/` ever contains a `channels` folder or a file over 2 MB.

## 4. Verify

1. Open your `workers.dev` address. You should see the channel buttons and video.
2. In the browser's network tab, check that a `.m3u8` response is `application/vnd.apple.mpegurl` and a `.ts` is `video/mp2t` (Safari's native HLS needs the right type). If they are wrong, tell me; the fix is in `deploy.sh`.
3. If media fails to load with a CORS error, re-run `tools/deploy.sh cors` and check `SITE_ORIGIN` matches the page address exactly (scheme, no trailing slash).

## 5. Day-to-day workflow

```
python3 tools/ingest.py --fast --jobs 2 ~/path/to/channel ...   # new/changed videos only
python3 tools/schedule.py                                       # when the library changed
tools/deploy.sh media                                           # push new files
```
Adding or removing videos changes the loop length, so "now playing" jumps once for everyone.

If you re-encode a video that is already uploaded, its segments keep the same names. Browsers and Cloudflare's edge may serve the old ones for up to 30 days. Purge the cache for the bucket (or the affected prefix) after re-encoding.

To remove a video or channel: delete its prefix in R2 (dashboard, or `rclone purge R2:bucket/channels/<ch>/<path>` with `RCLONE_CONFIG_R2_*` set), delete the source or run `ingest.py --prune`, and re-run `schedule.py`, `deploy.sh media`.

## 6. Adding a custom domain later

1. Register a domain (Cloudflare Registrar sells at cost) or move an existing domain's nameservers to Cloudflare.
2. Bucket, Settings, Custom Domains: add `media.<yourdomain>`. Unlike r2.dev, this is served through Cloudflare's CDN with caching.
3. Add a custom domain to the site Worker (Worker, Settings, Domains & Routes). Set `SITE_ORIGIN=https://<yourdomain>` in `~/.tv-app-env` and re-run `tools/deploy.sh cors`.
4. Set `MEDIA_BASE=https://media.<yourdomain>` and run `tools/deploy.sh site`. Nothing else changes.

If you later want to restrict viewing, put Cloudflare Access in front of the site hostname. Access in front of a cross-origin media domain is awkward; the cleaner route is serving media through the same Worker on one hostname, with the R2 bucket bound to it. Ask me to build that if you get there.
