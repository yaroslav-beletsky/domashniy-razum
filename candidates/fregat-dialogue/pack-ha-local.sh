#!/bin/sh
# Package only verified source files; even a stray credential in out/ is not copied.
set -eu
cd "$(dirname "$0")"
(cd out/ha/station_llm && shasum -c ../../../HA-CANDIDATE.sha256)
awk '{print "station_llm/" substr($2, 3)}' HA-CANDIDATE.sha256 | (
  cd out/ha
  rm -f ../station_llm-dialogue-candidate.zip
  zip -Xq ../station_llm-dialogue-candidate.zip -@
)
