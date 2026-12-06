#!/bin/sh
# Roll back only to the accepted admin split; do not touch tokens or SQLite.
set -eu
export PATH="/opt/homebrew/bin:$HOME/.docker/bin:$PATH"
r=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
active="$r/../admin-split-preflight.dGIfLC/live/compose.sh"
old=station-llm-agent:before-private-facade-20261206
test "$(docker image inspect -f '{{.Id}}' "$old")" = "$(cat "$r/image-id.before")"
export STATION_AGENT_RELEASE_IMAGE=$old
sh "$r/compose.before.sh" config --format json | /usr/bin/python3 -c '
import json,sys
a=json.load(sys.stdin)["services"]["agent"]
assert a["image"] == "station-llm-agent:before-private-facade-20261206"
assert {(p.get("host_ip"),p["published"],p["target"]) for p in a["ports"]} == {("0.0.0.0","4100",4100),("127.0.0.1","4101",4101)}'
sh "$r/compose.before.sh" up -d --no-deps --pull never agent
temp="$active.rollback.$$"
trap 'rm -f "$temp"' EXIT
install -m 700 "$r/compose.before.sh" "$temp"
mv -f "$temp" "$active"
