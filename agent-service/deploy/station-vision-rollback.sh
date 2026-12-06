#!/bin/sh
# Read-only planner. Select one reviewed form explicitly; never restore .last-good.
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")/station-vision-release" && pwd)
test "$#" = 7 || test "$#" = 8 || {
  echo 'Usage: station-vision-rollback.sh CONTAINER HOST_CONFIG OLD_GATEWAY.json OLD_AGENT.json FORWARD_PLAN NEW_PLAN primary|fallback [REVIEWED_PLAN]' >&2; exit 2;
}
gateway=$1 host=$2
umask 077
work=$(mktemp -d "${TMPDIR:-/tmp}/station-vision-rollback.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
python3 "$root/check-compose.py" --detached "$3" "$4"
. "$root/station-vision-config-check.sh"
station_config_collect 2>"$work/error" || { echo 'Vision config collection failed; no changes applied.' >&2; exit 1; }
shift 4
python3 "$root/config-patch.py" --rollback "$work" "$host" "$@"
