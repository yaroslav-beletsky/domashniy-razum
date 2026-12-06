#!/bin/sh
# Два токена адаптера. Содержимое не печатает.
#
#   ha_bridge_token   — токен, которым HA ходит в адаптер. Новый.
#   agent-admin.token — копия AGENT_ADMIN_TOKEN из runtime.env агента.
#                       secrets/ha-agent.token — токен Home Assistant, не этот.
#
# Повторный запуск отказывается, если файл уже есть: не затирать токен,
# который уже вписан в HA. Перевыпуск: HA_BRIDGE_TOKEN_FORCE=1.

set -eu

DEST="${HA_BRIDGE_SECRETS:-$HOME/Documents/docker/station-llm-prod/secrets/ha-bridge}"
AGENT_TOKEN="${HA_AGENT_TOKEN_FILE:-$HOME/Documents/docker/station-llm-prod/secrets/ha-agent.token}"
OUT="$DEST/ha_bridge_token"

# Наличие файла не проверяем: этот скрипт выпускает только токен HA.
# Админ-токен агента сюда не копируется.

mkdir -p "$DEST"
chmod 700 "$DEST"

if [ -f "$OUT" ] && [ "${HA_BRIDGE_TOKEN_FORCE:-0}" != "1" ]; then
  echo "отказ: $OUT уже есть. Перевыпуск затрёт токен в HA. HA_BRIDGE_TOKEN_FORCE=1, если это намеренно." >&2
  exit 1
fi

# 32 байта hex, 64 символа. Длиннее минимума адаптера (16).
TOKEN=$(openssl rand -hex 32)
umask 077
printf '%s\n' "$TOKEN" > "$OUT"
chmod 600 "$OUT"
unset TOKEN

# Копия для передачи владельцу. Тот же файл, те же права, вне git.
install -m 600 "$OUT" "$DEST/token-for-home-assistant"

echo "записано, содержимое не показано:"
echo "  $OUT"
echo "  $DEST/token-for-home-assistant"
echo "админ-токен агента этим скриптом не выпускается"
