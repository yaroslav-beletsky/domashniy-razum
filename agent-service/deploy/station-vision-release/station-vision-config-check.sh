#!/bin/sh
# Source this helper, or execute it via the preview/rollback wrappers.
station_config_collect() {
  cp "$host" "$work/host" || return
  docker exec "$gateway" sh -ec 'cat "$OPENCLAW_CONFIG_PATH"' > "$work/container-before" || return
  cmp -s "$work/host" "$work/container-before" || return
  for sample in first fresh; do
    if [ "$sample" = fresh ] && [ "${collect_plugins:-0}" = 1 ]; then
      docker exec "$gateway" sh -ec 'openclaw gateway call plugins.list --params "{}" --url "ws://127.0.0.1:${OPENCLAW_GATEWAY_PORT:-18789}" --token "$OPENCLAW_GATEWAY_TOKEN" --json' > "$work/plugins" || return
    fi
    docker exec "$gateway" sh -ec 'openclaw gateway call config.get --params "{}" --url "ws://127.0.0.1:${OPENCLAW_GATEWAY_PORT:-18789}" --token "$OPENCLAW_GATEWAY_TOKEN" --json' > "$work/$sample" || return
  done
  docker exec "$gateway" sh -ec 'cat "$OPENCLAW_CONFIG_PATH"' > "$work/container-after"
}
