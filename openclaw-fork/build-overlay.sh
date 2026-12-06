#!/bin/sh
# Build a local overlay from already compiled pristine/patched assets and verify it.
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
docker=${DOCKER:-$HOME/.orbstack/bin/docker}
stock=ghcr.io/openclaw/openclaw@sha256:3d081c5db1445fcd10b5e0826834511b1f75e974fa1c2a78a94cb81898bc9f23
pristine=station-gateway-unpatched-proof:2026.11.8
patched=station-gateway-patched-assets:2026.11.8
tag=${1:-station-openclaw:2026.11.8-station-voice-overlay-r1}
work=$(mktemp -d "${TMPDIR:-/tmp}/station-overlay.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
sh "$root/prove-stock-dist.sh" "$pristine"
for image in "$stock" "$patched"; do
  test "$("$docker" --context orbstack image inspect --format '{{.Os}}/{{.Architecture}}' "$image")" = linux/arm64
  case "$image" in "$stock") suffix=stock ;; *) suffix=patched ;; esac
  "$docker" --context orbstack run --rm --pull never --network none --read-only \
    --entrypoint sh "$image" -c 'cd /app/dist && tar -cf - -- *.mjs native-hook-relay/*.mjs' > "$work/$suffix.tar"
done
python3 "$root/stage-overlay.py" "$work/stock.tar" "$work/patched.tar" "$work/context" > "$work/allow.json"
"$docker" --context orbstack build --platform linux/arm64 --pull=false --network none \
  -f "$root/Dockerfile.overlay" -t "$tag" "$work/context"
sh "$root/verify-overlay.sh" "$tag" "$work/allow.json"
