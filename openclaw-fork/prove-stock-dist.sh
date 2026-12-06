#!/bin/sh
# Usage: sh openclaw-fork/prove-stock-dist.sh <unpatched runtime-assets image>
# Compare emitted chunks containing existing sources touched by station-scene.patch.
set -eu
proof=${1:?укажите образ runtime-assets без патча}
stock=ghcr.io/openclaw/openclaw@sha256:3d081c5db1445fcd10b5e0826834511b1f75e974fa1c2a78a94cb81898bc9f23
docker=${DOCKER:-$HOME/.orbstack/bin/docker}
work=$(mktemp -d "${TMPDIR:-/tmp}/station-stock-proof.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
for image in "$stock" "$proof"; do
  test "$("$docker" --context orbstack image inspect --format '{{.Os}}/{{.Architecture}}' "$image")" = linux/arm64
done
inventory() {
  "$docker" --context orbstack run --rm -i --pull never --network none --read-only \
    --entrypoint node "$1" <<'JS'
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const root = '/app/dist';
const region = /^\/\/#region (src\/(?:agents\/provider-transport-fetch\.ts|gateway\/(?:openai-http\.ts|openai-compatible-agent-run\.ts|server-methods\/chat-send-commentary-media\.ts)|infra\/host-env-security-policy\.(?:json|js)))\r?$/gm;
for (const rel of fs.readdirSync(root, {recursive:true}).sort()) {
  if (!rel.endsWith('.mjs')) continue;
  const file = path.join(root, rel);
  if (!fs.statSync(file).isFile()) continue;
  const bytes = fs.readFileSync(file);
  const regions = [...bytes.toString('utf8').matchAll(region)].map(m => m[1]);
  if (regions.length) {
    console.log([rel, bytes.length, crypto.createHash('sha256').update(bytes).digest('hex'), ...regions].join('\t'));
  }
}
JS
}
inventory "$stock" > "$work/stock"
inventory "$proof" > "$work/proof"
for name in provider-transport-fetch.ts openai-http.ts openai-compatible-agent-run.ts chat-send-commentary-media.ts host-env-security-policy.json; do
  grep -Fq "/$name" "$work/stock"
  grep -Fq "/$name" "$work/proof"
done
diff -u --label stock --label unpatched "$work/stock" "$work/proof"
extract() {
  ref=$1
  shift
  "$docker" --context orbstack run --rm --pull never --network none --read-only \
    --entrypoint tar "$ref" -C /app/dist -cf - -- "$@"
}
set --
while IFS="$(printf '\t')" read -r rel _; do
  set -- "$@" "$rel"
done < "$work/stock"
mkdir "$work/stock-chunks" "$work/proof-chunks"
for kind in stock proof; do
  case "$kind" in stock) image=$stock ;; proof) image=$proof ;; esac
  extract "$image" "$@" > "$work/chunks.tar"
  tar -xf "$work/chunks.tar" -C "$work/$kind-chunks"
done
for rel do cmp "$work/stock-chunks/$rel" "$work/proof-chunks/$rel"; done
printf 'Stock chunks are byte-identical: %s\n' "$#"
