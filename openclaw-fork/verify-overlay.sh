#!/bin/sh
# Verify a proposed local overlay against the pinned stock Gateway.
set -eu
test "$#" -eq 2
root=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
stock=ghcr.io/openclaw/openclaw@sha256:3d081c5db1445fcd10b5e0826834511b1f75e974fa1c2a78a94cb81898bc9f23
docker=${DOCKER:-$HOME/.orbstack/bin/docker}
d() { "$docker" --context orbstack "$@"; }
out=$(mktemp -d "${TMPDIR:-/tmp}/station-overlay-verify.XXXXXXXX")
old_c= new_c=
clean() {
  if [ -n "$old_c" ]; then d rm "$old_c" >/dev/null 2>&1 || :; fi
  if [ -n "$new_c" ]; then d rm "$new_c" >/dev/null 2>&1 || :; fi
  rm -rf "$out"
}
trap clean EXIT
d image inspect "$stock" "$1" > "$out/images.json"
python3 - "$out/images.json" <<'PY'
import json, sys
base, overlay = json.load(open(sys.argv[1]))
for im in (base, overlay):
    assert (im['Os'], im['Architecture']) == ('linux', 'arm64')
assert base['Config'] == overlay['Config'], 'runtime configuration changed'
layers = base['RootFS']['Layers']
assert len(overlay['RootFS']['Layers']) == len(layers) + 1
assert overlay['RootFS']['Layers'][:-1] == layers, 'stock image layers changed'
PY
old_c=$(d create --network none "$stock")
new_c=$(d create --network none "$1")
d export "$old_c" > "$out/stock.tar"
d export "$new_c" > "$out/overlay.tar"
python3 "$root/compare-overlay-rootfs.py" "$out/stock.tar" "$out/overlay.tar" "$2"
