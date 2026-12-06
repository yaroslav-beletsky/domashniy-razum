"""Core-only UI demo; no integrations are contacted and nothing is persisted."""

import ipaddress
from pathlib import Path
import re
import ssl
from types import MappingProxyType

from aiohttp import web
from homeassistant.components.http.const import KEY_HASS_REFRESH_TOKEN_ID, KEY_HASS_USER
from homeassistant.config_entries import ConfigEntryState
from homeassistant.helpers.http import HomeAssistantView, KEY_AUTHENTICATED
import voluptuous as vol

DOMAIN = "fregat_dialogue_demo"
PATH = "/api/fregat_dialogue_demo/v1"
SCRIPT = "/fregat_dialogue_demo/card-v1.js"
HEADERS = {"Cache-Control": "no-store, private", "X-Content-Type-Options": "nosniff"}
ID = re.compile(r"[a-zA-Z0-9_-]{1,64}")
LAN = ipaddress.IPv4Network("192.168.88.0/24")
STATIONS = MappingProxyType({
    1: ("192.168.88.48-5555", "ДЕМО: бумажный маяк на столе.", "ДЕМО: у вымышленного маяка загорелся свет."),
    2: ("192.168.88.79-5555", "ДЕМО: нарисуем ракету с тремя окнами.", "ДЕМО: воображаемая ракета осталась на рисунке."),
    10: ("192.168.88.27-5555", "ДЕМО: в сказочной коробке лежит компас.", "ДЕМО: вымышленная стрелка показывает север."),
})


def load_config(raw):
    if not isinstance(raw, dict) or set(raw) != {"lan_peer", "stations"}:
        raise ValueError
    cidr = ipaddress.IPv4Network(raw["lan_peer"], strict=True)
    peer = cidr.network_address
    if (cidr.prefixlen != 32 or raw["lan_peer"] != f"{peer}/32"
            or peer not in LAN or peer in {LAN.network_address, LAN.broadcast_address}):
        raise ValueError
    stations = raw["stations"]
    if (not isinstance(stations, dict) or any(type(i) is not int for i in stations)
            or set(stations) != set(STATIONS)):
        raise ValueError
    bindings = {}
    for station, item in stations.items():
        if not isinstance(item, dict) or set(item) != {"entry_id", "subentry_id"}:
            raise ValueError
        pair = (item["entry_id"], item["subentry_id"])
        if not all(isinstance(part, str) and ID.fullmatch(part) for part in pair):
            raise ValueError
        bindings[station] = pair
    if len(set(bindings.values())) != len(STATIONS):
        raise ValueError
    return str(peer), MappingProxyType(bindings)


def CONFIG_SCHEMA(config):
    try:
        load_config(config[DOMAIN])
    except (ValueError, KeyError, TypeError):
        raise vol.Invalid("invalid DEMO configuration", path=[DOMAIN]) from None
    return config


def direct_tls(request, permitted):
    # HA middleware can rewrite remote and scheme; use the actual socket.
    transport = request.transport
    tls = transport.get_extra_info("ssl_object") if transport is not None else None
    peer = transport.get_extra_info("peername") if transport is not None else None
    return (
        isinstance(tls, (ssl.SSLObject, ssl.SSLSocket)) and tls.version() in {"TLSv1.2", "TLSv1.3"}
        and isinstance(peer, tuple) and len(peer) == 2 and peer[0] == permitted
        and not any(h.lower() in {"forwarded", "x-real-ip"} or h.lower().startswith("x-forwarded-") for h in request.headers)
    )


def owner(hass, station):
    target = STATIONS[station][0]
    matches = []
    # Local read-only registry lookup. Even a malformed/conflicting duplicate denies access.
    for entry in hass.config_entries.async_entries("station_llm"):
        for subid, sub in entry.subentries.items():
            if sub.subentry_type != "station":
                continue
            sid, device = sub.data.get("station_id"), sub.data.get("device")
            if sid == station or str(sid) == str(station) or device == target:
                matches.append((entry.entry_id, subid) if (
                    entry.state is ConfigEntryState.LOADED and type(sid) is int and sid == station and device == target
                ) else None)
    return matches[0] if len(matches) == 1 else None


def admin(request):
    # Middleware already authenticated the HA Bearer; signed URLs and system auth are not accepted.
    user = request.get(KEY_HASS_USER)
    return (
        request.get(KEY_AUTHENTICATED) is True and bool(request.get(KEY_HASS_REFRESH_TOKEN_ID))
        and request.headers.get("Authorization", "").startswith("Bearer ")
        and user is not None and user.is_active is True and user.is_admin is True and not user.system_generated
    )


class ReadView(HomeAssistantView):
    url = PATH + "/{entry_id}/{subentry_id}/{station_id}"
    name = "api:fregat_dialogue_demo:read"
    # Check HA middleware's authentication explicitly to put no-store on every view denial.
    requires_auth = False
    cors_allowed = False

    def __init__(self, hass, peer, bindings):
        self.hass = hass
        self.peer = peer
        self.bindings = bindings

    async def get(self, request, entry_id, subentry_id, station_id):
        if not direct_tls(request, self.peer) or not admin(request) or self.hass.is_stopping:
            return web.Response(status=403, headers=HEADERS)
        if (request.query_string or request.can_read_body or not ID.fullmatch(entry_id)
                or not ID.fullmatch(subentry_id) or station_id not in {"1", "2", "10"}
                or request.rel_url.raw_path != f"{PATH}/{entry_id}/{subentry_id}/{station_id}"):
            return web.Response(status=400, headers=HEADERS)
        station = int(station_id)
        pair = (entry_id, subentry_id)
        if self.bindings[station] != pair or owner(self.hass, station) != pair:
            return web.Response(status=403, headers=HEADERS)
        _, heard, speech = STATIONS[station]
        return web.json_response({"demo": True, "station_id": station, "heard": heard, "speech": speech}, headers=HEADERS)


class ScriptView(HomeAssistantView):
    url = SCRIPT
    name = "api:fregat_dialogue_demo:script"
    requires_auth = False  # Lovelace loads the module without Bearer. No fixture rows in this JS.
    cors_allowed = False

    def __init__(self, peer, source):
        self.peer = peer
        self.source = source

    async def get(self, request):
        if not direct_tls(request, self.peer):
            return web.Response(status=403, headers=HEADERS)
        return web.Response(body=self.source, content_type="text/javascript", headers=HEADERS)


async def async_setup(hass, config):
    peer, bindings = load_config(config[DOMAIN])
    script = await hass.async_add_executor_job(Path(__file__).with_name("card-v1.js").read_bytes)
    hass.http.register_view(ReadView(hass, peer, bindings))
    hass.http.register_view(ScriptView(peer, script))
    return True
