#!/bin/sh
set -eu
export PATH="/opt/homebrew/bin:$HOME/.docker/bin:$PATH"
r=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
cd "$r/../.."
old=$(cat "$r/image-ref.before")
new=$(cat "$r/image-ref.after")
test "$(docker image inspect -f '{{.Id}}' "$old")" = "$(cat "$r/image-id.before")"
# Change only the agent image pin and only if it is still our release. Do
# not overwrite parallel panel/HA changes or restore a stale application DB.
/usr/bin/python3 "$r/set-agent-image.py" docker-compose.yml "$new" "$old"
docker compose up -d --no-deps --pull never agent
