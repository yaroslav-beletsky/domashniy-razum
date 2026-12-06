"""One domain-scoped pull loop and read-only views. No ingest routes."""

import asyncio
import re
import ssl
from pathlib import Path

from aiohttp import web
from homeassistant.components.http import require_admin
from homeassistant.config_entries import ConfigEntryState
from homeassistant.helpers.http import HomeAssistantView

from .const import CONF_DEVICE, CONF_HOST, CONF_STATION_ID, DOMAIN, SUBENTRY_STATION
from .dialogue_pull import (
    HOST, LEASE_S, MAX_AGE_MS, PERIOD_S, STATIONS, fetch_snapshot, projection_session, wall_ms,
)

HEADERS = {"Cache-Control": "no-store, private", "X-Content-Type-Options": "nosniff"}


class CoreDialogue:
    def __init__(self, hass, context, key):
        self.hass = hass
        self.context, self.key = context, key
        self.loop = asyncio.get_running_loop()
        self.entries = {}
        self.snapshots = {}
        self.expiry = None
        self.task = None
        self.stopped = False

    def attach(self, entry_id):
        if not self.stopped:
            self.entries.setdefault(entry_id, object())
            self._start()

    def _start(self):
        if self.entries and self.task is None and not self.stopped:
            task = self.hass.async_create_background_task(self._run(), "station_llm dialogue pull", eager_start=False)
            self.task = task
            task.add_done_callback(self._done)

    def _done(self, task):
        self.task = None
        # If attach raced the last detach, wait for the old session to close before restarting.
        if task.cancelled():
            self._start()
        else:
            task.exception()  # Fail closed without logging exception data.
            self.stopped = True
            self.key = None
            self.snapshots.clear()
            self._expire()

    async def detach(self, entry_id):
        self.entries.pop(entry_id, None)
        for station, (owner, _, _) in list(self.snapshots.items()):
            if owner[0] == entry_id:
                self.snapshots.pop(station)
        self._expire()
        if not self.entries:
            await self._cancel()

    async def shutdown(self):
        self.stopped = True
        self.entries.clear()
        self.snapshots.clear()
        self._expire()
        try:
            await self._cancel()
        finally:
            self.key = None

    async def _cancel(self):
        if (task := self.task) is not None:
            if not task.done() and not task.cancelling():
                task.cancel()
            await asyncio.shield(asyncio.gather(task, return_exceptions=True))

    def owner(self, station):
        matches = []
        target = STATIONS[station]
        for entry in self.hass.config_entries.async_entries(DOMAIN):
            for subid, sub in entry.subentries.items():
                if sub.subentry_type != SUBENTRY_STATION:
                    continue
                sid, device = sub.data.get(CONF_STATION_ID), sub.data.get(CONF_DEVICE)
                if sid == station or str(sid) == str(station) or device == target:
                    matches.append((entry.entry_id, subid, self.entries[entry.entry_id])
                        if entry.entry_id in self.entries and entry.state is ConfigEntryState.LOADED
                        and entry.data.get(CONF_HOST) == HOST and type(sid) is int and sid == station and device == target
                        else None)
        return matches[0] if not self.stopped and len(matches) == 1 else None

    async def _run(self):
        async with projection_session(self.context) as session:
            while not self.stopped:
                started = self.loop.time()
                self._expire()
                for station in STATIONS:
                    owner = self.owner(station)
                    if owner is None:
                        continue
                    snapshot = await fetch_snapshot(session, self.key, station)
                    if snapshot is not None and owner == self.owner(station):
                        self._publish(station, owner, snapshot)
                    # Do not keep a second reference over sleep / next request.
                    del snapshot
                await asyncio.sleep(max(0, PERIOD_S - (self.loop.time() - started)))

    def _publish(self, station, owner, snapshot):
        cutoff = wall_ms() - MAX_AGE_MS
        remaining = min([LEASE_S, *((row["ts_ms"] - cutoff) / 1000 for rows in snapshot.values() for row in rows)])
        self.snapshots[station] = (owner, self.loop.time() + max(0, remaining), snapshot)
        self._expire()

    def _expire(self):
        if self.expiry is not None:
            self.expiry.cancel()
            self.expiry = None
        now = self.loop.time()
        for station, (owner, deadline, _) in list(self.snapshots.items()):
            if deadline <= now or owner != self.owner(station):
                self.snapshots.pop(station)
        if self.snapshots:
            self.expiry = self.loop.call_at(min(item[1] for item in self.snapshots.values()), self._expire)

    def read(self, station, owner):
        self._expire()
        if station not in self.snapshots:
            return None
        saved_owner, until, doc = self.snapshots[station]
        ttl = int((until - self.loop.time()) * 1000)
        if saved_owner != owner or ttl <= 0:
            return None
        cutoff = wall_ms() - MAX_AGE_MS
        rows = {field: [row for row in items if row["ts_ms"] > cutoff] for field, items in doc.items()}
        ttl = min([ttl, *(row["ts_ms"] - cutoff for items in rows.values() for row in items)])
        return {"station_id": station, "device": STATIONS[station], "ttl_ms": ttl, **rows}


def native_tls(request):
    # Forwarded headers can clone scheme/remote, not the socket TLS object.
    transport = request.transport
    tls = transport.get_extra_info("ssl_object") if transport is not None else None
    return isinstance(tls, (ssl.SSLObject, ssl.SSLSocket)) and tls.version() in {"TLSv1.2", "TLSv1.3"}


class DialogueReadView(HomeAssistantView):
    url = "/api/station_llm/dialogue/{entry_id}/{station_id}"
    name = "api:station_llm:dialogue_read"
    requires_auth = True
    cors_allowed = False

    def __init__(self, core):
        self.core = core

    @require_admin
    async def get(self, request, entry_id, station_id):
        if not native_tls(request):
            return web.Response(status=403, headers=HEADERS)
        if (request.query_string or station_id not in {"1", "2", "10"}
                or not re.fullmatch(r"[a-zA-Z0-9_-]{1,64}", entry_id)):
            return web.Response(status=400, headers=HEADERS)
        station = int(station_id)
        owner = self.core.owner(station)
        if owner is None or owner[0] != entry_id:
            return web.Response(status=403, headers=HEADERS)
        return web.json_response({"snapshot": self.core.read(station, owner)}, headers=HEADERS)


class DialogueScriptView(HomeAssistantView):
    url = "/station_llm/dialogue-pull-v1.js"
    name = "api:station_llm:dialogue_script"
    requires_auth = False  # Static code only: HA's module loader attaches no Bearer.
    cors_allowed = False

    def __init__(self, core):
        self.core = core

    async def get(self, request):
        if not native_tls(request) or not any(self.core.owner(station) for station in STATIONS):
            return web.Response(status=403, headers=HEADERS)
        return web.FileResponse(Path(__file__).with_name("dialogue-pull-v1.js"),
                                headers=HEADERS | {"Content-Type": "text/javascript"})
