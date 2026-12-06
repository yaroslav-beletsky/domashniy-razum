#!/bin/sh
# Read-only preflight and private plan. No writes to Gateway.
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
test "$#" = 6 || test "$#" = 7 || { echo 'Usage: station-vision-enable.sh GATEWAY.json AGENT.json PLUGIN_DIR HOST_CONFIG_DIR CONTAINER NEW_PLAN [REVIEWED_PLAN]' >&2; exit 2; }
python3 "$root/check-compose.py" "$1" "$2" "$3" "$4"
(cd "$3" && shasum -c "$root/plugin/SHA256SUMS")
host=$4/openclaw.json gateway=$5
shift 5
sh "$root/station-vision-preview.sh" "$gateway" "$host" "$@"
