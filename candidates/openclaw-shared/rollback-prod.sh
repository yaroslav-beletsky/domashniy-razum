#!/bin/sh
# Run on the Mac mini; no history is restored or deleted by config rollback.
set -eu
export PATH=/opt/homebrew/bin:/opt/homebrew/sbin:$PATH
base="$HOME/Documents/docker"
prod="$base/station-llm-prod"
r="$prod/rollback/brain-split-20261205"
gateway="$base/openclaw-station-test/openclaw.json"
test "$(docker image inspect -f '{{.Id}}' station-llm-agent:prod)" = "$(cat "$r/agent-image.before")"
cp "$r/compose.before.yml" "$prod/docker-compose.yml"
(cd "$prod" && docker compose up -d --no-deps --pull never agent)
if ! cmp -s "$r/gateway.before.json" "$gateway"; then
  # Existing bind mount follows the old inode until a container mount is recreated;
  # write the original file in place, then restart the same container.
  cat "$r/gateway.before.json" > "$gateway"
  docker restart openclaw-station-test
fi
