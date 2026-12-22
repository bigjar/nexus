#!/usr/bin/env bash
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
profile=${1:-debug}
case "$profile" in debug|release) ;; *) echo "usage: scripts/build.sh [debug|release]" >&2; exit 2;; esac
export CARGO_NET_GIT_FETCH_WITH_CLI=true
export CARGO_PROFILE_DEV_DEBUG=0 CARGO_PROFILE_DEV_INCREMENTAL=false
export CARGO_PROFILE_TEST_DEBUG=0 CARGO_PROFILE_TEST_INCREMENTAL=false

receipt_input=$(mktemp)
trap 'rm -f "$receipt_input" "${temporary:-}"' EXIT
node "$repo/desktop/scripts/build-receipt.cjs" begin "$repo" "$receipt_input"

if [[ $(uname -s) == Darwin ]]; then
  "$repo/computer-use/build.sh"
fi
if [[ ! -d "$repo/browser/node_modules" ]]; then
  (cd "$repo/browser" && npm ci --prefer-offline)
fi
(cd "$repo/browser" && npm run build)
if [[ ! -d "$repo/web/node_modules" ]]; then
  (cd "$repo/web" && npm ci --prefer-offline)
fi
(cd "$repo/web" && npm run build)

args=(build --locked -p nexus --bin nexus -j "${NEXUS_BUILD_JOBS:-${WB_BUILD_JOBS:-4}}")
if [[ "${CARGO_NET_OFFLINE:-0}" == 1 ]]; then args+=(--offline); fi
if [[ "$profile" == release ]]; then args+=(--release); fi
(cd "$repo" && cargo "${args[@]}")

source_binary="$repo/target/$profile/nexus"
info=$("$source_binary" --build-info)
case "$info" in
  *'"desktop_host":true'*) ;;
  *) echo "Build did not report desktop_host support." >&2; exit 1;;
esac

destination="$repo/bin/$profile"
mkdir -p "$destination"
temporary=$(mktemp "$destination/.nexus.XXXXXX")
cp "$source_binary" "$temporary"
chmod +x "$temporary"
mv "$temporary" "$destination/nexus"

node "$repo/desktop/scripts/build-receipt.cjs" finish "$repo" "$receipt_input" "$destination/nexus" "$profile" "$info"
printf 'Built: %s\n' "$destination/nexus"
