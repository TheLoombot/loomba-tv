#!/usr/bin/env bash
# Deploy to Cloudflare: media -> R2 (via rclone), site -> Pages (via wrangler).
#
# Usage: tools/deploy.sh <media|site|all> [--dry-run]
#
# Environment (export these in your shell; never commit them):
#   media: R2_ACCOUNT_ID  R2_BUCKET  R2_ACCESS_KEY_ID  R2_SECRET_ACCESS_KEY
#   site:  MEDIA_BASE     PAGES_PROJECT        e.g. MEDIA_BASE=https://pub-xxxx.r2.dev
#
# Only playable output is uploaded (segments, playlists, schedules, channels.json).
# catalog.json holds local source paths and is never uploaded. Nothing is ever deleted
# remotely; remove a channel or video with `rclone purge`/`delete` yourself.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PUBLIC="$ROOT/public"
DIST="$ROOT/dist"

cmd="${1:-}"; shift || true
DRY=()
for a in "$@"; do
  case "$a" in
    --dry-run) DRY=(--dry-run) ;;
    *) echo "unknown option: $a" >&2; exit 2 ;;
  esac
done

need() { for v in "$@"; do [[ -n "${!v:-}" ]] || { echo "missing environment variable: $v" >&2; exit 1; }; done; }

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
  local common=(--transfers 16 --checkers 32 --progress ${DRY[@]+"${DRY[@]}"})

  # Order matters: segments, then playlists, then schedules, then the channel list, so
  # nothing ever points at a file that has not been uploaded yet.
  echo "== segments"
  rclone copy "$PUBLIC/channels" "$dest/channels" "${common[@]}" --include "*.ts" \
    --header-upload "Content-Type: video/mp2t" \
    --header-upload "Cache-Control: public, max-age=2592000"
  echo "== playlists"
  rclone copy "$PUBLIC/channels" "$dest/channels" "${common[@]}" --include "*.m3u8" \
    --header-upload "Content-Type: application/vnd.apple.mpegurl" \
    --header-upload "Cache-Control: public, max-age=3600"
  echo "== schedules"
  rclone copy "$PUBLIC/channels" "$dest/channels" "${common[@]}" --include "schedule.json" \
    --header-upload "Content-Type: application/json" \
    --header-upload "Cache-Control: public, max-age=60"
  echo "== channels.json"
  rclone copyto "$PUBLIC/channels.json" "$dest/channels.json" "${common[@]}" \
    --header-upload "Content-Type: application/json" \
    --header-upload "Cache-Control: public, max-age=60"
}

deploy_site() {
  need MEDIA_BASE PAGES_PROJECT
  # MEDIA_BASE is written into JavaScript, so only accept a plain https URL.
  [[ "$MEDIA_BASE" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?(/[A-Za-z0-9._~/-]*)?$ ]] \
    || { echo "MEDIA_BASE must be a plain https URL, got: $MEDIA_BASE" >&2; exit 1; }

  rm -rf "$DIST"; mkdir -p "$DIST"
  cp "$PUBLIC/index.html" "$PUBLIC/player.js" "$PUBLIC/robots.txt" "$PUBLIC/_headers" "$DIST/"
  printf 'window.MEDIA_BASE = "%s";\n' "${MEDIA_BASE%/}" > "$DIST/config.js"
  echo "built $DIST (MEDIA_BASE=${MEDIA_BASE%/})"

  if [[ ${#DRY[@]} -gt 0 ]]; then echo "dry run: not publishing"; return; fi
  command -v npx >/dev/null || { echo "npx not found (install Node.js)" >&2; exit 1; }
  (cd "$ROOT" && npx --yes wrangler pages deploy "$DIST" --project-name "$PAGES_PROJECT" --branch main)
}

case "$cmd" in
  media) deploy_media ;;
  site)  deploy_site ;;
  all)   deploy_media; deploy_site ;;
  *) sed -n '2,13p' "$0"; exit 2 ;;
esac
