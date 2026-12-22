#!/usr/bin/env bash
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
profile=${1:-debug}
export WORKBENCH_SIGN_IDENTITY="${WORKBENCH_SIGN_IDENTITY:-auto}"
"$repo/scripts/build.sh" "$profile"
cd "$repo/desktop"
if [[ ! -d "$repo/desktop/node_modules" ]]; then
  npm ci --prefer-offline
fi
WORKBENCH_DESKTOP_PROFILE="$profile" WORKBENCH_SIGN_IDENTITY="$WORKBENCH_SIGN_IDENTITY" npm run package
