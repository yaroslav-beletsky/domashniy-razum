#!/bin/sh
# Build a proof artifact, not a deployable Gateway. Uses the MacBook only.
# --patched emits a comparison artifact after a pristine proof has passed.
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
revision=2d4ab292114df2ab9670c91c9b846f701c565bd7
proof=station-gateway-unpatched-proof:2026.11.8
docker=${DOCKER:-$HOME/.orbstack/bin/docker}
mode=${1:-}
case "$mode" in
  '') ;;
  --patched)
    sh "$root/prove-stock-dist.sh" "$proof"
    proof=station-gateway-patched-assets:2026.11.8
    set -- --build-arg OPENCLAW_DOCKER_BUILD_TSDOWN_MAX_OLD_SPACE_MB=4096 \
      --build-arg 'OPENCLAW_DOCKER_BUILD_NODE_OPTIONS=--max-old-space-size=6144'
    ;;
  *) exit 2 ;;
esac
src=$(mktemp -d "${TMPDIR:-/tmp}/station-stock-source.XXXXXXXX")
trap 'rm -rf "$src"' EXIT
git -C "$src" init -q
git -C "$src" fetch -q --depth=1 "${STATION_OPENCLAW_SOURCE:-https://github.com/openclaw/openclaw.git}" "$revision"
git -C "$src" checkout -q --detach FETCH_HEAD
test "$(git -C "$src" rev-parse HEAD)" = "$revision"
if [ "$mode" = --patched ]; then
  git -C "$src" apply "$root/station-scene.patch"
fi
"$docker" --context orbstack build --platform linux/arm64 --target runtime-assets \
  --build-arg GITHUB_ACTIONS=true \
  --build-arg "GIT_COMMIT=$revision" \
  --build-arg OPENCLAW_BUILD_TIMESTAMP=2026-11-24T01:22:16.701Z \
  --build-arg OPENCLAW_DOCKER_BUILD_VERSION=2026.11.8 \
  --build-arg OPENCLAW_EXTENSIONS=diagnostics-otel,codex \
  "$@" -t "$proof" "$src"
if [ -z "$mode" ]; then
  sh "$root/prove-stock-dist.sh" "$proof"
fi
