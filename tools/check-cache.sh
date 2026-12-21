#!/usr/bin/env bash
# Check that media is served with the right headers and cached at Cloudflare's edge.
#
# Usage: tools/check-cache.sh
# Uses MEDIA_BASE from ~/.tv-app-env (or $TV_APP_ENV) and a real segment and playlist
# from public/channels. Requests each twice: the second should show cf-cache-status: HIT.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ENV_FILE="${TV_APP_ENV:-$HOME/.tv-app-env}"
if [[ -z "${MEDIA_BASE:-}" && -f "$ENV_FILE" ]]; then
  set -a; source "$ENV_FILE"; set +a   # shellcheck disable=SC1090
fi
: "${MEDIA_BASE:?MEDIA_BASE is not set (see ~/.tv-app-env)}"
BASE="${MEDIA_BASE%/}"

seg="$(cd "$ROOT/public" && find channels -name seg_00000.ts | head -1)"
[[ -n "$seg" ]] || { echo "no local segment found under public/channels" >&2; exit 1; }
pl="$(dirname "$seg")/index.m3u8"

check() {
  local url="$1"
  echo "--- $url"
  for i in 1 2; do
    echo "request $i:"
    curl -sS -D - -o /dev/null "$url" \
      | grep -iE '^(HTTP/|cf-cache-status|age|cache-control|content-type)' | tr -d '\r' | sed 's/^/  /'
  done
}

check "$BASE/$seg"
check "$BASE/$pl"
echo
echo "Want: HTTP 200; segment content-type video/mp2t; playlist application/vnd.apple.mpegurl;"
echo "      request 2 shows cf-cache-status: HIT (MISS then HIT is fine on a first request)."
