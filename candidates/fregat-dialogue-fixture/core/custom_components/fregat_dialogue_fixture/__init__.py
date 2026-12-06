"""Read-only companion integration for the synthetic App. No platforms or entities."""

import asyncio
import logging
from pathlib import Path
import ssl
import time

from aiohttp import web
import voluptuous as vol
from homeassistant.config_entries import ConfigEntryState
from homeassistant.helpers.http import HomeAssistantView, KEY_AUTHENTICATED
from homeassistant.components.http.const import KEY_HASS_REFRESH_TOKEN_ID, KEY_HASS_USER

from .transport import ID, STATIONS, fetch, load_config, load_context

DOMAIN = "fregat_dialogue_fixture"
PATH = "/api/fregat_dialogue_fixture/v1"
SCRIPT = "/fregat_dialogue_fixture/card-v1.js"
HEADERS = {"Cache-Control": "no-store, private", "X-Content-Type-Options": "nosniff"}
_LOGGER = logging.getLogger(__name__)


def CONFIG_SCHEMA(config):
    # Make the stock HA config check meaningful without opening the RAM mount.
    try:
        load_config(config[DOMAIN])
    except (ValueError, KeyError, TypeError) as err:
        raise vol.Invalid("invalid fixture configuration", path=[DOMAIN]) from err
    return config


def direct_tls(request, permitted):
    t = request.transport
    tls = t.get_extra_info("ssl_object") if t else None
    peer = t.get_extra_info("peername") if t else None
    return (
        isinstance(tls, (ssl.SSLObject, ssl.SSLSocket)) and tls.version() in {"TLSv1.2", "TLSv1.3"}
        and isinstance(peer, tuple) and len(peer) == 2 and peer[0] == permitted
        and not any(h.lower() in {"forwarded", "x-real-ip"} or h.lower().startswith("x-forwarded-") for h in request.headers)
    )


def owner(hass, station):
    target = STATIONS[station]
    matches = []
    for entry in hass.config_entries.async_entries("station_llm"):
        for subid, sub in entry.subentries.items():
            if sub.subentry_type != "station":
                continue
            sid, device = sub.data.get("station_id"), sub.data.get("device")
            if sid == station or str(sid) == str(station) or device == target:
                matches.append((entry.entry_id, subid, entry, sub) if (
                    entry.state is ConfigEntryState.LOADED and type(sid) is int and sid == station and device == target
                ) else None)
    return matches[0] if len(matches) == 1 else None


def admin(request):
    # HA's middleware already validated the Bearer token. Never inspect a proxy identity.
    user = request.get(KEY_HASS_USER)
    return (
        request.get(KEY_AUTHENTICATED) is True and bool(request.get(KEY_HASS_REFRESH_TOKEN_ID))
        and request.headers.get("Authorization", "").startswith("Bearer ")
        and user is not None and user.is_active is True and user.is_admin is True and not user.system_generated
    )


class ReadView(HomeAssistantView):
    url = PATH + "/{entry_id}/{subentry_id}/{station_id}"
    name = "api:fregat_dialogue_fixture:read"
    # Apply HA middleware results in get so even auth denials carry no-store.
    requires_auth = False
    cors_allowed = False

    def __init__(self, hass, context, settings):
        self.hass = hass
        self.context = context
        self.app_ip, self.pin, self.peer, self.bindings = settings
        self.slots = asyncio.Semaphore(3)

    def check(self, station, pair):
        if self.bindings.get(station) != pair or not (current := owner(self.hass, station)) or current[:2] != pair:
            return None
        return current[2:]

    async def get(self, request, entry_id, subentry_id, station_id):
        if not direct_tls(request, self.peer) or not admin(request):
            return web.Response(status=403, headers=HEADERS)
        if (request.query_string or request.can_read_body or not ID.fullmatch(entry_id)
                or not ID.fullmatch(subentry_id) or station_id not in {"1", "2", "10"}
                or request.rel_url.raw_path != f"{PATH}/{entry_id}/{subentry_id}/{station_id}"):
            return web.Response(status=400, headers=HEADERS)
        station = int(station_id)
        pair = (entry_id, subentry_id)
        if not (before := self.check(station, pair)):
            return web.Response(status=403, headers=HEADERS)
        if self.slots.locked():
            return web.Response(status=503, headers=HEADERS)
        try:
            async with self.slots:
                value = await fetch(self.app_ip, self.pin, self.context, station)
                received = time.monotonic()
        except (OSError, EOFError, ValueError, RecursionError, asyncio.LimitOverrunError):
            return web.Response(status=503, headers=HEADERS)
        after = self.check(station, pair)
        if (not admin(request) or not after or after[0] is not before[0] or after[1] is not before[1]
                or self.hass.is_stopping):
            return web.Response(status=403, headers=HEADERS)
        if value is not None:
            value["ttl_ms"] -= int((time.monotonic() - received) * 1000) + 1
            if value["ttl_ms"] <= 0:
                value = None
        return web.json_response({"snapshot": value}, headers=HEADERS)


class ScriptView(HomeAssistantView):
    url = SCRIPT
    name = "api:fregat_dialogue_fixture:script"
    requires_auth = False  # HA module loader does not send its Bearer token; static JS only.
    cors_allowed = False

    def __init__(self, peer, source):
        self.peer = peer
        self.source = source

    async def get(self, request):
        if not direct_tls(request, self.peer):
            return web.Response(status=403, headers=HEADERS)
        return web.Response(body=self.source, content_type="text/javascript", headers=HEADERS)


def prepare(config):
    settings = load_config(config)
    context = load_context(settings[1])
    script = Path(__file__).with_name("card-v1.js").read_bytes()
    return context, settings, script


async def async_setup(hass, config):
    try:
        context, settings, script = await hass.async_add_executor_job(prepare, config[DOMAIN])
    except (OSError, ValueError, TypeError, KeyError):
        _LOGGER.warning("Fregat fixture disabled: configuration or isolated credential unavailable")
        return False
    hass.http.register_view(ReadView(hass, context, settings))
    hass.http.register_view(ScriptView(settings[2], script))
    return True
