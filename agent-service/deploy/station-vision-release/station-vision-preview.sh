#!/bin/sh
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
test "$#" = 3 || test "$#" = 4 || { echo 'Usage: station-vision-preview.sh CONTAINER HOST_CONFIG NEW_PLAN [REVIEWED_PLAN] | CONTAINER HOST_CONFIG --verify PATCH_REPLY' >&2; exit 2; }
gateway=$1 host=$2
if [ "$3" != --verify ]; then collect_plugins=1; fi
umask 077
work=$(mktemp -d "${TMPDIR:-/tmp}/station-vision-preview.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
. "$root/station-vision-config-check.sh"
station_config_collect 2>"$work/error" || { echo 'Vision config collection failed; no changes applied.' >&2; exit 1; }
shift 2
if [ "$1" = --verify ]; then python3 "$root/config-patch.py" --verify "$work" "$host" "$2"; exit; fi
python3 "$root/config-patch.py" "$work" "$host" "$@"
