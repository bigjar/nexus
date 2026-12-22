#!/usr/bin/env bash
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
binary=${NEXUS_BIN:-${WORKBENCH_BIN:-"$repo/bin/debug/nexus"}}
if [[ ! -x "$binary" ]]; then
  echo "Run scripts/build.sh first." >&2
  exit 1
fi
info=$("$binary" --build-info 2>/dev/null) || {
  echo "Rebuild with scripts/build.sh: binary missing --build-info." >&2
  exit 1
}
export WORKBENCH_BROWSER_SERVICE=${WORKBENCH_BROWSER_SERVICE:-"$repo/browser/dist/server.js"}
exec "$binary" --data "$repo/data" --workspace "$repo" --web "$repo/web/dist" "$@"
