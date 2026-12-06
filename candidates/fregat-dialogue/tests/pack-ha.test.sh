#!/bin/sh
# Verify the package excludes unlisted files, even if they land under out/ha/station_llm.
set -eu
cd "$(dirname "$0")/.."
file="out/ha/station_llm/.synthetic-unlisted-token"
test ! -e "$file"
trap 'rm -f "$file"' EXIT
printf '%s\n' only-a-synthetic-packaging-marker > "$file"
sh pack-ha-local.sh
zip=out/station_llm-dialogue-candidate.zip
unzip -tq "$zip"
expected=$(awk '{print "station_llm/" substr($2,3)}' HA-CANDIDATE.sha256 | LC_ALL=C sort)
actual=$(unzip -Z1 "$zip" | LC_ALL=C sort)
test "$expected" = "$actual"
if unzip -p "$zip" | grep -q only-a-synthetic-packaging-marker; then exit 1; fi
