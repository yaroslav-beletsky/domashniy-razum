#!/bin/sh
set -eu
cd "$(dirname "$0")"
base=../fregat-dialogue/baseline
(cd "$base/bridge" && shasum -c ../bridge.sha256)
(cd "$base/ha" && shasum -c ../ha.sha256)
rm -rf out/bridge out/ha
mkdir -p out/bridge out/ha/station_llm
cp -R "$base/bridge/." out/bridge/
cp bridge/*.mjs out/bridge/src/
cp -R "$base/ha/." out/ha/station_llm/
for name in __init__.py manifest.json dialogue_http.py dialogue_push.py dialogue-push-v1.js; do
  cp "ha/$name" out/ha/station_llm/
done
