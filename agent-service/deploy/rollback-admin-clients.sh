#!/bin/sh
# Run only as part of a separately authorized coordinated rollback, after the old Agent is ready.
set -eu
umask 077
export PATH="/opt/homebrew/bin:$HOME/.docker/bin:$PATH"
r=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
case ${1:-} in
  --check) mode=check; token= ;;
  --apply) mode=apply; token=${2:?provide path to the new shared rollback token file} ;;
  *) echo 'Usage: rollback-admin-clients.sh --check | --apply /path/to/rollback-token' >&2; exit 2 ;;
esac
work=$(mktemp -d "${TMPDIR:-/tmp}/station-admin-rollback.XXXXXX")
trap 'rm -rf "$work"' EXIT
trap 'exit 1' HUP INT TERM
cd "$r/../.."
if [ "$mode" = check ]; then
  /usr/bin/python3 "$r/rollback-admin-clients.py" "$r" "$work"
  docker compose -p station-llm-prod -f "$work/clients.json" config --quiet
  exit 0
fi
/usr/bin/python3 "$r/rollback-admin-clients.py" "$r" "$work" "$token"
docker compose -p station-llm-prod -f "$work/clients.json" config --quiet
docker compose -p station-llm-prod -f "$work/clients.json" up -d --no-deps --pull never ha-bridge
docker compose -p station-llm-prod -f "$work/clients.json" up -d --no-deps --pull never panel
