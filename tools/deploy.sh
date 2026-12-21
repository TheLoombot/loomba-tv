#!/usr/bin/env bash
# Deploy to Cloudflare: media -> R2 (via rclone), site -> a Worker with static assets (wrangler).
#
# Usage: tools/deploy.sh <media|site|cors|all> [--dry-run]
#   media  upload encoded video, playlists, schedules and channels.json to R2
#   site   build dist/ and publish it as the Worker's static assets
#   cors   apply the bucket CORS rule (allows SITE_ORIGIN and http://localhost:8000)
#   all    media + site (run `cors` once separately)
#
# Settings come from ~/.tv-app-env (or the file named by $TV_APP_ENV), loaded automatically.
# Keep that file outside the repo and readable only by you (chmod 600). Variables already
# set in your shell win over the file, so `MEDIA_BASE=... tools/deploy.sh site` still works.
#   media: R2_ACCOUNT_ID  R2_BUCKET  R2_ACCESS_KEY_ID  R2_SECRET_ACCESS_KEY
#   site:  MEDIA_BASE     WORKER_NAME          e.g. MEDIA_BASE=https://pub-xxxx.r2.dev
#   cors:  R2_BUCKET      SITE_ORIGIN          e.g. SITE_ORIGIN=https://name.you.workers.dev
#
# Only playable output is uploaded (segments, playlists, schedules, channels.json).
# catalog.json holds local source paths and is never uploaded. Nothing is ever deleted
# remotely; remove a channel or video with `rclone purge`/`delete` yourself.
# Everything below is one brace group, so bash reads the whole script before running any of it.
# (Bash normally reads a script as it goes, so editing this file during a long upload would
# make the running copy fail with a bogus syntax error.)
{
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PUBLIC="$ROOT/public"
DIST="$ROOT/dist"

# ---- load settings (shell-provided values take precedence over the file) ----
ENV_FILE="${TV_APP_ENV:-$HOME/.tv-app-env}"
SETTINGS="R2_ACCOUNT_ID R2_BUCKET R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY MEDIA_BASE WORKER_NAME SITE_ORIGIN"
if [[ -f "$ENV_FILE" ]]; then
  perms="$(stat -f '%Lp' "$ENV_FILE" 2>/dev/null || stat -c '%a' "$ENV_FILE" 2>/dev/null || echo 600)"
  if [[ "${perms: -2}" != "00" ]]; then
    echo "warning: $ENV_FILE is readable by other users; run: chmod 600 $ENV_FILE" >&2
  fi
  for v in $SETTINGS; do
    if [[ -n "${!v:-}" ]]; then eval "preset_$v=\"\${$v}\""; fi
  done
  set -a
  # shellcheck disable=SC1090
  source "$ENV_FILE"
  set +a
  for v in $SETTINGS; do
    if [[ -n "$(eval "echo \"\${preset_$v:-}\"")" ]]; then eval "export $v=\"\$preset_$v\""; fi
  done
elif [[ -n "${TV_APP_ENV:-}" ]]; then
  echo "TV_APP_ENV file not found: $ENV_FILE" >&2; exit 1
fi

cmd="${1:-}"; shift || true
DRY=()
for a in "$@"; do
  case "$a" in
    --dry-run) DRY=(--dry-run) ;;
    *) echo "unknown option: $a" >&2; exit 2 ;;
  esac
done

need() { for v in "$@"; do [[ -n "${!v:-}" ]] || { echo "missing environment variable: $v" >&2; exit 1; }; done; }

run_rclone() {
  if [[ ${#DRY[@]} -eq 0 ]]; then rclone "$@"; return; fi
  # dry run: count what would be uploaded, show anything that looks like an error
  local out; out="$(mktemp)"
  rclone "$@" >"$out" 2>&1 || { cat "$out" >&2; rm -f "$out"; return 1; }
  grep -iE "ERROR|failed|denied|forbidden" "$out" | head -5 || true
  echo "   would upload $(grep -c 'Skipped copy as --dry-run' "$out") file(s)"
  rm -f "$out"
}

deploy_media() {
  need R2_ACCOUNT_ID R2_BUCKET R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY
  command -v rclone >/dev/null || { echo "rclone not found (brew install rclone)" >&2; exit 1; }
  [[ -f "$PUBLIC/channels.json" ]] || { echo "public/channels.json missing; run tools/ingest.py first" >&2; exit 1; }

  export RCLONE_CONFIG_R2_TYPE=s3
  export RCLONE_CONFIG_R2_PROVIDER=Cloudflare
  export RCLONE_CONFIG_R2_ACCESS_KEY_ID="$R2_ACCESS_KEY_ID"
  export RCLONE_CONFIG_R2_SECRET_ACCESS_KEY="$R2_SECRET_ACCESS_KEY"
  export RCLONE_CONFIG_R2_ENDPOINT="https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com"
  export RCLONE_CONFIG_R2_NO_CHECK_BUCKET=true

  local dest="R2:${R2_BUCKET}"
  # A dry run prints one summary line per step instead of a line per file.
  local common
  if [[ ${#DRY[@]} -gt 0 ]]; then
    common=(--transfers 16 --checkers 32 --dry-run --log-level NOTICE)
  else
    common=(--transfers 16 --checkers 32 --progress)
  fi

  # Order matters: segments, then playlists, then schedules, then the channel list, so
  # nothing ever points at a file that has not been uploaded yet.
  echo "== segments"
  run_rclone copy "$PUBLIC/channels" "$dest/channels" "${common[@]}" --include "*.ts" \
    --header-upload "Content-Type: video/mp2t" \
    --header-upload "Cache-Control: public, max-age=2592000"
  echo "== playlists"
  run_rclone copy "$PUBLIC/channels" "$dest/channels" "${common[@]}" --include "*.m3u8" \
    --header-upload "Content-Type: application/vnd.apple.mpegurl" \
    --header-upload "Cache-Control: public, max-age=3600"
  echo "== schedules"
  run_rclone copy "$PUBLIC/channels" "$dest/channels" "${common[@]}" --include "schedule.json" \
    --header-upload "Content-Type: application/json" \
    --header-upload "Cache-Control: public, max-age=60"
  echo "== channels.json"
  run_rclone copyto "$PUBLIC/channels.json" "$dest/channels.json" "${common[@]}" \
    --header-upload "Content-Type: application/json" \
    --header-upload "Cache-Control: public, max-age=60"
}

deploy_site() {
  need MEDIA_BASE WORKER_NAME
  [[ "$WORKER_NAME" =~ ^[a-z0-9][a-z0-9-]*$ ]] || { echo "WORKER_NAME must be lowercase letters, digits and hyphens" >&2; exit 1; }
  # MEDIA_BASE is written into JavaScript, so only accept a plain https URL.
  [[ "$MEDIA_BASE" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?(/[A-Za-z0-9._~/-]*)?$ ]] \
    || { echo "MEDIA_BASE must be a plain https URL, got: $MEDIA_BASE" >&2; exit 1; }

  rm -rf "$DIST"; mkdir -p "$DIST"
  cp "$PUBLIC/index.html" "$PUBLIC/player.js" "$PUBLIC/robots.txt" "$PUBLIC/_headers" "$DIST/"
  printf 'window.MEDIA_BASE = "%s";\n' "${MEDIA_BASE%/}" > "$DIST/config.js"
  echo "built $DIST (MEDIA_BASE=${MEDIA_BASE%/})"

  # Safety net: the site is a few small files. Refuse to publish if media ever ends up in dist/.
  if [[ -e "$DIST/channels" ]] || [[ -n "$(find "$DIST" -type f -size +2M | head -1)" ]]; then
    echo "refusing to deploy: dist/ contains a channels folder or a file over 2 MB" >&2; exit 1
  fi

  if [[ ${#DRY[@]} -gt 0 ]]; then echo "dry run: not publishing"; return; fi
  command -v npx >/dev/null || { echo "npx not found (install Node.js)" >&2; exit 1; }
  # Run wrangler from an empty scratch folder, not the repo: recent versions auto-detect the
  # current directory as a project and can start scanning it (that would include public/channels).
  # Assets-only Worker: no script, just the files in dist/ served as a static site.
  # The config keeps workers.dev and Preview URLs OFF: without it, every deploy re-enables both.
  # The site's custom domain is attached in the dashboard and is not touched by this.
  [[ "$DIST" != *\"* && "$DIST" != *\\* ]] || { echo "unsupported characters in path: $DIST" >&2; exit 1; }
  # With workers.dev off, the custom domain is the only way in, so declare it too (SITE_ORIGIN
  # must be set; it is validated as a plain https origin). Re-attaching an attached domain is a no-op.
  local routes=""
  if [[ -n "${SITE_ORIGIN:-}" ]]; then
    [[ "$SITE_ORIGIN" =~ ^https://[A-Za-z0-9.-]+$ ]] \
      || { echo "SITE_ORIGIN must be an https origin with no path or trailing slash, got: $SITE_ORIGIN" >&2; exit 1; }
    routes="  \"routes\": [{ \"pattern\": \"${SITE_ORIGIN#https://}\", \"custom_domain\": true }],"
  else
    echo "warning: SITE_ORIGIN not set; deploying without declaring the custom domain" >&2
  fi
  local scratch; scratch="$(mktemp -d)"
  cat > "$scratch/wrangler.jsonc" <<JSON
{
  "name": "$WORKER_NAME",
  "compatibility_date": "2026-12-17",
  "workers_dev": false,
  "preview_urls": false,
${routes}
  "assets": { "directory": "$DIST" }
}
JSON
  ( cd "$scratch" && npx --yes wrangler deploy --config "$scratch/wrangler.jsonc" ) \
    && rm -rf "$scratch" || { rm -rf "$scratch"; exit 1; }
}

deploy_cors() {
  need R2_BUCKET SITE_ORIGIN
  [[ "$SITE_ORIGIN" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?$ ]] \
    || { echo "SITE_ORIGIN must be an https origin with no path or trailing slash, got: $SITE_ORIGIN" >&2; exit 1; }
  local scratch; scratch="$(mktemp -d)"
  cat > "$scratch/cors.json" <<JSON
{
  "rules": [
    {
      "allowed": {
        "origins": ["$SITE_ORIGIN", "http://localhost:8000"],
        "methods": ["GET", "HEAD"],
        "headers": ["*"]
      },
      "maxAgeSeconds": 3600
    }
  ]
}
JSON
  cat "$scratch/cors.json"
  if [[ ${#DRY[@]} -gt 0 ]]; then echo "dry run: not applying"; rm -rf "$scratch"; return; fi
  command -v npx >/dev/null || { echo "npx not found (install Node.js)" >&2; exit 1; }
  ( cd "$scratch" && npx --yes wrangler r2 bucket cors set "$R2_BUCKET" --file "$scratch/cors.json" ) \
    && rm -rf "$scratch" || { rm -rf "$scratch"; exit 1; }
}

case "$cmd" in
  media) deploy_media ;;
  site)  deploy_site ;;
  cors)  deploy_cors ;;
  all)   deploy_media; deploy_site ;;
  *) sed -n '2,20p' "$0"; exit 2 ;;
esac
exit
}
