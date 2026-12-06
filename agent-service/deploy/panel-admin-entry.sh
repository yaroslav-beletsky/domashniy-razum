#!/bin/sh
set -eu
PANEL_VOICE_SECRET=$(cat /run/panel-voice.token)
test -n "$PANEL_VOICE_SECRET"
export PANEL_VOICE_SECRET
exec "$@"
