"""Core views: machine ingress and separate admin-only browser read."""

import asyncio
import os
import re
import ssl
import stat
from pathlib import Path

from aiohttp import web
from aiohttp.web_protocol import RequestPayloadError
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from homeassistant.components.http import require_admin
from homeassistant.config_entries import ConfigEntryState
from homeassistant.helpers.http import HomeAssistantView

from .const import CONF_DEVICE, CONF_STATION_ID, DOMAIN, SUBENTRY_STATION
from .dialogue_push import BASE, MAX_BODY, TARGET_DEVICE, TARGET_ID, PushStore, hex_value

PUBLIC_FILE = Path(__file__).with_name("dialogue-ed25519.pub")
MAC_IPV4 = "192.168.88.207"
HEADERS = {"Cache-Control": "no-store, private", "X-Content-Type-Options": "nosniff"}


def load_public_key(path=PUBLIC_FILE):
    # Exactly 32 raw Ed25519 public bytes; never load PEM/private key on Core.
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
        with os.fdopen(fd, "rb") as handle:
            mode = os.fstat(handle.fileno()).st_mode
            if not stat.S_ISREG(mode) or mode & 0o022:
                return None
            data = handle.read(33)
            return Ed25519PublicKey.from_public_bytes(data) if len(data) == 32 else None
    except (OSError, ValueError):
        return None


def response(status, data=None):
    if data is None:
        result = web.Response(status=status, headers=HEADERS)
        if status >= 400:
            result.force_close()
        return result
    return web.json_response(data, status=status, headers=HEADERS)


def native_tls(request):
    # HA can clone scheme/remote from headers; it cannot change the socket TLS object.
    transport = request.transport
    tls = transport.get_extra_info("ssl_object") if transport is not None else None
    return isinstance(tls, (ssl.SSLObject, ssl.SSLSocket)) and tls.version() in {"TLSv1.2", "TLSv1.3"}


def tls_read(handler):
    async def guarded(self, request, *args, **kwargs):
        if not native_tls(request):
            return response(403)
        return await handler(self, request, *args, **kwargs)
    return guarded


class CoreDialogue:
    def __init__(self, hass, key):
        self.hass = hass
        self.store = PushStore(key)
        self.readers = 0
        self.timer = None
        self.loop = asyncio.get_running_loop()

    def accepts(self, request):
        transport = request.transport
        peer = transport.get_extra_info("peername") if transport is not None else None
        return isinstance(peer, tuple) and len(peer) == 2 and peer[0] == MAC_IPV4

    def owner(self):
        entries = []
        for entry in self.hass.config_entries.async_entries(DOMAIN):
            if entry.state is not ConfigEntryState.LOADED:
                continue
            for sub in entry.subentries.values():
                if sub.subentry_type != SUBENTRY_STATION:
                    continue
                sid, device = sub.data.get(CONF_STATION_ID), sub.data.get(CONF_DEVICE)
                if sid == TARGET_ID or device == TARGET_DEVICE:
                    entries.append(entry.entry_id if type(sid) is int and sid == TARGET_ID and device == TARGET_DEVICE else None)
        return entries[0] if len(entries) == 1 else None

    def forget(self):
        if self.timer:
            self.timer.cancel()
            self.timer = None
        self.store.snapshot = None
        self.store.challenges.clear()

    def expire(self):
        self.timer = None
        self.store.expire()
        if self.store.snapshot:
            self.timer = self.loop.call_later(max(0.001, self.store.snapshot[0] - self.store.clock()), self.expire)


def framing(request, length):
    return (not request.query_string
        and not request.headers.getall("Transfer-Encoding", []) and not request.headers.getall("Content-Encoding", [])
        and len(request.headers.getall("Content-Length", [])) == 1 and length == request.content_length)


class ChallengeView(HomeAssistantView):
    url = f"{BASE}/challenge"
    name = "api:station_llm:dialogue_challenge"
    requires_auth = False
    cors_allowed = False

    def __init__(self, core):
        self.core = core

    async def post(self, request):
        if not native_tls(request):
            return response(403)
        if not framing(request, 0):
            return response(400)
        if not self.core.accepts(request) or self.core.owner() is None or self.core.store.key is None:
            return response(403)
        nonce = self.core.store.challenge()
        return response(200, {"challenge": nonce}) if nonce else response(429)


class SnapshotView(HomeAssistantView):
    url = f"{BASE}/snapshot"
    name = "api:station_llm:dialogue_ingress"
    requires_auth = False
    cors_allowed = False
    max_body_size = MAX_BODY

    def __init__(self, core):
        self.core = core

    async def post(self, request):
        if not native_tls(request):
            return response(403)
        length = request.content_length
        if length is None or not 1 <= length <= MAX_BODY or not framing(request, length):
            return response(413 if length and length > MAX_BODY else 400)
        if request.headers.getall("Content-Type", []) != ["application/json"]:
            return response(415)
        if not self.core.accepts(request):
            return response(403)
        nonces = request.headers.getall("X-Dialogue-Challenge", [])
        signatures = request.headers.getall("X-Dialogue-Signature", [])
        if len(nonces) != 1 or len(signatures) != 1 or not hex_value(nonces[0], 64) or not hex_value(signatures[0], 128):
            return response(403)
        owner = self.core.owner()
        if self.core.store.key is None or owner is None or nonces[0] not in self.core.store.challenges:
            return response(403)
        if self.core.readers >= 2:
            return response(429)
        self.core.readers += 1
        try:
            async with asyncio.timeout(2):
                raw = await request.content.readexactly(length)
        except (TimeoutError, asyncio.IncompleteReadError, OSError, RequestPayloadError):
            return response(400)
        finally:
            self.core.readers -= 1
        if self.core.owner() != owner or not self.core.store.ingest(nonces[0], signatures[0], raw):
            return response(403)
        if self.core.timer:
            self.core.timer.cancel()
        self.core.timer = self.core.loop.call_later(max(0, self.core.store.snapshot[0] - self.core.store.clock()), self.core.expire)
        return response(204)


class DialogueReadView(HomeAssistantView):
    url = "/api/station_llm/dialogue/{entry_id}/{station_id}"
    name = "api:station_llm:dialogue_read"
    requires_auth = True

    def __init__(self, core):
        self.core = core

    @tls_read
    @require_admin
    async def get(self, request, entry_id, station_id):
        if request.query_string or station_id != str(TARGET_ID) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,64}", entry_id):
            return response(400)
        if self.core.store.key is None or self.core.owner() != entry_id:
            return response(403)
        return response(200, {"snapshot": self.core.store.read()})


class DialogueScriptView(HomeAssistantView):
    url = "/station_llm/dialogue-push-v1.js"
    name = "api:station_llm:dialogue_script"
    requires_auth = False  # JS module loader does not attach an HA Bearer; this is static code only.
    cors_allowed = False

    def __init__(self, core):
        self.core = core

    async def get(self, request):
        if not native_tls(request) or self.core.store.key is None or self.core.owner() is None:
            return response(403)
        return web.FileResponse(Path(__file__).with_name("dialogue-push-v1.js"),
                                headers=HEADERS | {"Content-Type": "text/javascript"})
