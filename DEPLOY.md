# Deploying to Cloudflare (R2 + a static-assets Worker)

Media (HLS segments, playlists, schedules) lives in an **R2** bucket; the player page is a small static site published as a **Worker with static assets** (Cloudflare has merged Pages into Workers; the dashboard's "Create" flow now makes these). The page loads media cross-origin from `MEDIA_BASE` (see `public/config.js`).

Sections 1-5 get you running on free addresses (the bucket on `r2.dev`, the site on `workers.dev`), which is fine for trying it out. Section 6 moves to your own domain, which is the recommended steady state.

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
tools/deploy.sh media              # upload media to R2 (never deletes)
tools/deploy.sh prune              # list media in R2 that no longer exists locally
tools/deploy.sh prune --yes        # ...and delete it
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

1. Open your site address. You should see the channel buttons and video.
2. In the browser's network tab, check that a `.m3u8` response is `application/vnd.apple.mpegurl` and a `.ts` is `video/mp2t` (Safari's native HLS needs the right type). If they are wrong, tell me; the fix is in `deploy.sh`.
3. If media fails to load with a CORS error, re-run `tools/deploy.sh cors` and check `SITE_ORIGIN` matches the page address exactly (scheme, no trailing slash).

## 5. Day-to-day workflow

```
python3 tools/ingest.py ~/path/to/channel ...    # new/changed videos only; logs [n/total] per video
python3 tools/schedule.py                        # when the library changed; prints airtime per show
                                                 # (--strategy equal|sqrt|cap|proportional, --max-share 0.15)
tools/deploy.sh media                            # push new files
```
Ingest options: `--fast` (Apple hardware encoder), `--preset medium` (slower, about 10% smaller; default `faster`), `--prune` (remove entries for deleted sources), `--out DIR`. `--jobs N` rarely helps because ffmpeg already uses every core. Every command logs timestamps and its total elapsed time.

Videos in a channel's root folder each count as their own show for airtime; put them in folders (for example one per artist) to make them share one show.

To rename a show without re-encoding: change the `show` field on its videos in `public/channels/<channel>/catalog.json`, re-run `schedule.py --channel <channel>`, then `deploy.sh media`. (Renaming the source folder instead changes every video's id and re-encodes the whole show.) The name comes from the source folder again if a file is re-ingested.
Changing the library or the schedule settings moves the schedule's epoch, so "now playing" jumps once for everyone; re-running with nothing changed keeps it.

If you re-encode a video that is already uploaded, its segments keep the same names. Browsers and Cloudflare's edge may serve the old ones for up to 30 days. Purge the cache for the bucket (or the affected prefix) after re-encoding.

To remove a video or channel: delete the source (or run `ingest.py --prune`), re-run `schedule.py`, run `deploy.sh media` (so the schedules stop referencing it), then `deploy.sh prune` to see what is left in R2 and `deploy.sh prune --yes` to delete it. Prune only touches segments, playlists and `schedule.json` under `channels/`, refuses to run against an empty local folder, and refuses to delete over half the bucket unless you add `--force`.

## 6. Custom domain (recommended before sharing)

Use two hostnames, each one level under your domain: `tv.<yourdomain>` for the site and `tv-media.<yourdomain>` for the bucket. Don't nest them (`media.tv.<yourdomain>`): Cloudflare's free certificate covers only one level of subdomain.

1. **The domain's DNS must be managed by Cloudflare.** If it already is, skip to step 2. If it is elsewhere (a registrar's DNS), moving it can break websites and email, so do it in this order:
   1. Add the domain to Cloudflare (Free plan) and let it scan. Compare against the old DNS records one by one and add anything missing by hand. The scan usually misses MX, SPF, DKIM (`*._domainkey`) and verification CNAMEs. Set every record to **DNS only** (grey cloud), not proxied.
   2. **Turn off DNSSEC at the registrar first** (a DS record is published if it is on), then wait several hours. Changing nameservers with DNSSEC still on makes the domain stop resolving.
   3. Switch the nameservers at the registrar to the two Cloudflare gives you.
   4. Check with `dig` against a few public resolvers (`@1.1.1.1`, `@8.8.8.8`) that NS, A, MX and TXT answers match the old records, and that mail and the old website still work. Optionally re-enable DNSSEC in Cloudflare and add its DS record at the registrar.
2. **Site:** Worker, Settings, Domains & Routes, Add, Custom domain, `tv.<yourdomain>` (Cloudflare creates the DNS record and certificate).
3. **Media:** bucket, Settings, Custom Domains, Add, `tv-media.<yourdomain>`.
4. In `~/.tv-app-env` set:
   ```
   export SITE_ORIGIN=https://tv.<yourdomain>
   export MEDIA_BASE=https://tv-media.<yourdomain>
   ```
   then run `tools/deploy.sh cors` and `tools/deploy.sh site`. Nothing needs re-uploading. (`config.js` is cached for 5 minutes, so hard-refresh when testing.)
5. **Close the old addresses:** `wrangler r2 bucket dev-url disable tv-media` turns off the rate-limited `r2.dev` address. In the Worker's settings, turn off the `workers.dev` route and Preview URLs.
6. **Cache rule and check.** Cloudflare does not cache `.ts` or `.m3u8` by default (`cf-cache-status: DYNAMIC`), so every segment would hit R2. Add a Cache Rule: domain, Caching, Cache Rules, Create rule. When Hostname equals `tv-media.<yourdomain>`; then Cache eligibility "Eligible for cache", Edge TTL "Use cache-control header if present, bypass cache if not present". That honors the Cache-Control values the upload sets (segments 30 days, playlists 1 hour, schedule and channel list 60 s). Verify with `tools/check-cache.sh`: it requests a segment and a playlist twice, and the second request should show `cf-cache-status: HIT` with an `age` header and the right content types (`video/mp2t`, `application/vnd.apple.mpegurl`).

With the domain on Cloudflare you can later put Cloudflare Access in front of the site hostname. Access in front of a separate media hostname is awkward; the cleaner route is serving media through the same Worker on one hostname, with the R2 bucket bound to it. Ask me to build that if you get there.
