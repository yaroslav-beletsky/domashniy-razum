"""One-off admin read; no entities, HA bus, coordinator polling or Recorder."""

import os
import re
import stat

from aiohttp import web
from homeassistant.components.http import require_admin
from homeassistant.components.http.const import KEY_HASS_USER
from homeassistant.config_entries import ConfigEntryState
from homeassistant.helpers.http import HomeAssistantView

from .bridge import BridgeApiError, BridgeError, valid_dialogue_token
from .const import DOMAIN

_ENTRY = re.compile(r"[a-zA-Z0-9_-]{1,64}")
_STATION = re.compile(r"[1-9][0-9]{0,9}")
_HEADERS = {"Cache-Control": "no-store, private", "X-Content-Type-Options": "nosniff"}
_SECRET_FILE = "/run/secrets/station_llm_dialogue_token"


def _failure(status):
    return web.Response(status=status, headers=_HEADERS)


def _read_dialogue_token(path):
    """Standalone protected server file, never config entry data or a UI field."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
        with os.fdopen(fd, "rb") as handle:
            mode = os.fstat(handle.fileno()).st_mode
            if not stat.S_ISREG(mode) or mode & 0o077:
                return None
            text = handle.read(67).decode("ascii")
            token = text.removesuffix("\r\n") if text.endswith("\r\n") else text.removesuffix("\n")
            return token if valid_dialogue_token(token) else None
    except (OSError, UnicodeError):
        return None


class DialogueView(HomeAssistantView):
    url = "/api/station_llm/dialogue/{entry_id}/{station_id}"
    name = "api:station_llm:dialogue"
    requires_auth = True

    def __init__(self, hass):
        self._hass = hass
        self._active = set()

    @require_admin
    async def get(self, request, entry_id, station_id):
        if (request.query_string or not _ENTRY.fullmatch(entry_id)
            or not _STATION.fullmatch(station_id) or (station := int(station_id)) > 2_147_483_647):
            return _failure(400)

        def eligible():
            entry = self._hass.config_entries.async_get_entry(entry_id)
            if (entry is None or entry.domain != DOMAIN or entry.state is not ConfigEntryState.LOADED
                or not request[KEY_HASS_USER].is_admin):
                return None
            coordinator = getattr(entry, "runtime_data", None)
            if coordinator is None or "dialogue.read" not in coordinator.scopes or station not in coordinator.station_ids:
                return None
            return coordinator

        coordinator = eligible()
        if coordinator is None:
            return _failure(403)
        if entry_id in self._active:
            return _failure(429)
        self._active.add(entry_id)
        try:
            token = await self._hass.async_add_executor_job(_read_dialogue_token, _SECRET_FILE)
            if token is None or eligible() is not coordinator:
                return _failure(403)
            result = await coordinator.client.dialogue(station, token)
            if eligible() is not coordinator:
                return _failure(403)
            return web.json_response(result, headers=_HEADERS)
        except BridgeApiError as err:
            return _failure(403 if err.status in (401, 403, 404) else 503)
        except BridgeError:
            return _failure(503)
        finally:
            self._active.discard(entry_id)
