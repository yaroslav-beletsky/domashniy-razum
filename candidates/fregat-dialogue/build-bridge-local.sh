#!/bin/sh
# Only the explicitly selected local Colima instance, never the active context.
set -eu
set -f
cd "$(dirname "$0")"
unset DOCKER_HOST DOCKER_CONTEXT BUILDX_BUILDER
expected="sha256:4349b3e4b7b2c44ddd6d1cc1e56baba0c73483aaed581b85e0404748f2a98244"
base="station-llm-ha-bridge:fregat-dialogue-base-4349b3e4b7b2"
candidate="station-llm-ha-bridge:fregat-dialogue-candidate"
sock="unix://$HOME/.colima/default/docker.sock"
test "$(docker context inspect colima --format '{{(index .Endpoints "docker").Host}}')" = "$sock"
if docker --context colima ps --format '{{.Names}}' | grep -Eq '^station-llm-(agent-prod|ha-bridge)$'; then
  echo 'Refusing to build on a host running the station production containers.' >&2
  exit 1
fi
(cd baseline/bridge && shasum -c ../bridge.sha256)
test "$(docker --context colima image inspect --format '{{.Id}}' "$expected")" = "$expected"
docker --context colima image tag "$expected" "$base"
test "$(docker --context colima image inspect --format '{{.Id}}' "$base")" = "$expected"
docker --context colima buildx --builder colima build --network=none --pull=false --platform=linux/arm64 --provenance=false --load -t "$candidate" .
base_layers=$(docker --context colima image inspect --format '{{join .RootFS.Layers ":"}}' "$expected")
candidate_layers=$(docker --context colima image inspect --format '{{join .RootFS.Layers ":"}}' "$candidate")
test "${candidate_layers%:sha256:*}" = "$base_layers"
docker --context colima image inspect --format '{{.Id}}' "$candidate"
