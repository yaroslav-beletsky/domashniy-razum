#!/bin/sh
set -eu
cd "$(dirname "$0")"
unset DOCKER_HOST DOCKER_CONTEXT BUILDX_BUILDER
expected=sha256:4349b3e4b7b2c44ddd6d1cc1e56baba0c73483aaed581b85e0404748f2a98244
alias=station-llm-ha-bridge:fregat-dialogue-base-4349b3e4b7b2
output=station-llm-ha-bridge:fregat-dialogue-multi-0.4.0-local
sock="unix://$HOME/.colima/default/docker.sock"
test "$(docker context inspect colima --format '{{(index .Endpoints "docker").Host}}')" = "$sock"
if docker --context colima ps --format '{{.Names}}' | grep -Eq '^station-llm-(agent-prod|ha-bridge)$'; then exit 1; fi
test "$(docker --context colima image inspect --format '{{.Id}}' "$expected")" = "$expected"
docker --context colima image tag "$expected" "$alias"
test "$(docker --context colima image inspect --format '{{.Id}}' "$alias")" = "$expected"
# Normalize COPY timestamps independently of source checkout and the build cache.
ctx=$(mktemp -d "${TMPDIR:-/tmp}/dialogue-build.XXXXXX")
trap 'rm -rf "$ctx"' EXIT
mkdir -p "$ctx/bridge"
cp Dockerfile .dockerignore "$ctx/"
for name in server push projection projection-http projection-protocol; do cp "bridge/$name.mjs" "$ctx/bridge/"; done
find "$ctx" -exec env TZ=UTC touch -t 202612020000 {} +
case "${1:-}" in '') set -- ;; --no-cache) set -- --no-cache ;; *) exit 2 ;; esac
docker --context colima buildx --builder colima build "$@" --network=none --pull=false --platform=linux/arm64 \
  --provenance=false --build-arg SOURCE_DATE_EPOCH=1796169600 --load -t "$output" "$ctx"
base=$(docker --context colima image inspect --format '{{join .RootFS.Layers ":"}}' "$expected")
layers=$(docker --context colima image inspect --format '{{join .RootFS.Layers ":"}}' "$output")
test "${layers%:sha256:*}" = "$base"
docker --context colima image inspect --format '{{.Id}}' "$output"
