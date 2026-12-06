#!/bin/sh
# Local only: assemble candidates; no Docker, LAN or HA access.
set -eu
cd "$(dirname "$0")"
(cd baseline/bridge && shasum -c ../bridge.sha256)
(cd baseline/ha && shasum -c ../ha.sha256)
rm -rf out/bridge out/ha
rm -f out/station_llm-dialogue-candidate.zip
mkdir -p out/bridge out/ha/station_llm
cp -R baseline/bridge/. out/bridge/
cp -R overlay/bridge/. out/bridge/
cp -R baseline/ha/. out/ha/station_llm/
cp -R overlay/ha/. out/ha/station_llm/
