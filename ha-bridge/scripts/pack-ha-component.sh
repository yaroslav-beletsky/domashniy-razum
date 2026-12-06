#!/bin/sh
# Zip интеграции для Home Assistant.
# На верхнем уровне архива — папка station_llm/.
# Тесты, кэш и виртуальное окружение не входят.
# Результат по умолчанию: ha-bridge/dist/station_llm.zip. В git не кладётся.
# Необязательный аргумент — имя отдельного ZIP-кандидата.

set -eu
export COPYFILE_DISABLE=1

ROOT=$(CDPATH= cd -- "$(dirname "$0")/../.." && pwd)
SRC="$ROOT/custom_components/station_llm"
OUT_DIR="$ROOT/ha-bridge/dist"
NAME=${1:-station_llm.zip}
case "$NAME" in
  *[!A-Za-z0-9._-]*|.*) echo "нужно имя ZIP без пути" >&2; exit 1 ;;
  *.zip) ;;
  *) echo "нужно имя ZIP без пути" >&2; exit 1 ;;
esac
OUT="$OUT_DIR/$NAME"

if [ ! -f "$SRC/manifest.json" ]; then
  echo "нет $SRC/manifest.json" >&2
  exit 1
fi

mkdir -p "$OUT_DIR"
STAGE=$(mktemp -d)
trap 'rm -rf "$STAGE"' EXIT

tar -C "$ROOT/custom_components" \
  --exclude __pycache__ \
  --exclude .DS_Store \
  --exclude .venv \
  --exclude .pytest_cache \
  --exclude tests \
  --exclude "*.pyc" \
  -cf - station_llm | tar -C "$STAGE" -xf -

rm -f "$OUT"
(cd "$STAGE" && zip -qXr "$OUT" station_llm)

# В архиве не должно остаться запрещённого.
if unzip -l "$OUT" | grep -E 'pycache|\.venv|pytest_cache|/tests/|\.pyc$' >/dev/null; then
  echo "отказ: в архиве лишнее" >&2
  rm -f "$OUT"
  exit 1
fi
if ! unzip -l "$OUT" | grep -q 'station_llm/manifest.json'; then
  echo "отказ: нет station_llm/manifest.json" >&2
  rm -f "$OUT"
  exit 1
fi

echo "записано $OUT"
unzip -l "$OUT" | awk 'NR>3 {print}'
