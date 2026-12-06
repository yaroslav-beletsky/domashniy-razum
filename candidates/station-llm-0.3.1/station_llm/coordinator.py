"""Независимые снимки настроек и инкрементальные события."""

from __future__ import annotations

from datetime import timedelta
import asyncio
import logging
from time import monotonic
from typing import Any

from homeassistant.config_entries import ConfigEntryState
from homeassistant.core import HomeAssistant
from homeassistant.helpers.update_coordinator import DataUpdateCoordinator, UpdateFailed

from .bridge import BridgeApiError, BridgeAuthError, BridgeClient, BridgeConnectionError, BridgeError, VOICE_ID
from .const import (
    DOMAIN, EVENTS_ACTIVE_SECONDS, EVENTS_ACTIVE_WINDOW_SECONDS, EVENTS_IDLE_SECONDS, SCAN_INTERVAL_SECONDS,
)
from .logbook import async_publish_activity

_LOGGER = logging.getLogger(__name__)


class StationLlmCoordinator(DataUpdateCoordinator[dict[str, Any]]):
    """Снимок /v1/stations. Недоступный мост — ошибка координатора, не «выключено»."""

    def __init__(self, hass: HomeAssistant, client: BridgeClient, bridge_id: str, station_ids: tuple[int, ...],
                 scopes: frozenset[str], voice_station_ids: frozenset[int] = frozenset()) -> None:
        super().__init__(
            hass,
            _LOGGER,
            name=DOMAIN,
            update_interval=timedelta(seconds=SCAN_INTERVAL_SECONDS),
        )
        self.client = client
        self.bridge_id = bridge_id
        self.station_ids = station_ids
        self.scopes = scopes
        self.voice_station_ids = voice_station_ids
        self.events = StationEventsCoordinator(hass, client, station_ids) if "events.read" in scopes else None

    async def _async_update_data(self) -> dict[str, Any]:
        try:
            payload = await self.client.stations()
        except BridgeAuthError as err:
            raise UpdateFailed("неверный токен адаптера") from err
        except BridgeConnectionError as err:
            raise UpdateFailed("адаптер недоступен") from err
        except BridgeApiError as err:
            raise UpdateFailed("адаптер ответил ошибкой") from err
        if payload.get("available") is not True:
            raise UpdateFailed("мост недоступен")
        stations = payload.get("stations")
        if not isinstance(stations, list):
            raise UpdateFailed("адаптер не вернул станции")
        by_id = {}
        for row in stations:
            if isinstance(row, dict) and isinstance(row.get("id"), int):
                by_id[row["id"]] = row
        ids = [station_id for station_id in self.station_ids if station_id in by_id]
        settings_ids = ids if "settings.read" in self.scopes else []
        voice_ids = [station_id for station_id in ids if station_id in self.voice_station_ids and "voice.read" in self.scopes]
        settings_rows, voice_rows, budget_rows, voice_options = await asyncio.gather(
            asyncio.gather(*(self._settings(station_id) for station_id in settings_ids)),
            asyncio.gather(*(self._voice(station_id) for station_id in voice_ids)),
            asyncio.gather(*(self._voice_budget(station_id) for station_id in voice_ids)),
            self._voice_options(bool(voice_ids)),
        )
        settings = {station_id: result for station_id, result in zip(settings_ids, settings_rows) if result is not None}
        return {
            "bridge_id": payload.get("bridge_id") or self.bridge_id,
            "audit_known": payload.get("audit_known") is not False,
            "stations": by_id,
            "settings": settings,
            "voice": {station_id: result for station_id, result in zip(voice_ids, voice_rows) if result is not None},
            "voice_budget": {station_id: result for station_id, result in zip(voice_ids, budget_rows) if result is not None},
            "voice_options": voice_options,
        }

    async def _voice(self, station_id: int) -> dict | None:
        try:
            return await self.client.voice(station_id)
        except BridgeError:
            return None

    async def _voice_budget(self, station_id: int) -> dict | None:
        try:
            return await self.client.voice_budget(station_id)
        except BridgeError:
            return None

    async def _voice_options(self, enabled: bool) -> list[str]:
        if not enabled:
            return []
        try:
            rows = (await self.client.catalog()).get("voices")
        except BridgeError:
            return []
        if not isinstance(rows, list):
            return []
        ids = [row.get("id") for row in rows if isinstance(row, dict)]
        voices = [v for v in ids if isinstance(v, str) and VOICE_ID.fullmatch(v) and v not in ("inherit", "default")]
        return list(dict.fromkeys(("inherit", "default", *voices))) if voices else []

    async def _settings(self, station_id: int) -> dict | None:
        try:
            settings = await self.client.settings(station_id)
        except BridgeError:
            return None
        version = settings.get("config_version")
        if settings.get("station") != station_id or type(version) is not int or version < 0:
            return None
        options = settings.get("options")
        permissions = settings.get("permissions")
        if not isinstance(options, dict) or not isinstance(permissions, list):
            return None
        for field in ("alfred_mode", "brain"):
            values = options.get(field)
            if not isinstance(values, list) or not all(isinstance(value, str) and value for value in values):
                return None
        settings["permissions"] = [scope for scope in permissions if isinstance(scope, str)]
        return settings

    def settings(self, station_id: int) -> dict:
        return (self.data or {}).get("settings", {}).get(station_id, {})

    def station(self, station_id: int) -> dict[str, Any] | None:
        if not self.data:
            return None
        return self.data["stations"].get(station_id)


class StationEventsCoordinator(DataUpdateCoordinator[dict[int, dict]]):
    def __init__(self, hass: HomeAssistant, client: BridgeClient, station_ids: tuple[int, ...]) -> None:
        super().__init__(
            hass, _LOGGER, name=f"{DOMAIN}_events", always_update=False,
            update_interval=timedelta(seconds=EVENTS_IDLE_SECONDS),
        )
        self.client = client
        self.station_ids = station_ids
        self._active_until = 0.0
        self._snapshots: dict[int, dict] = {}
        self._live: set[int] = set()

    async def _fetch(self, station_id: int, after: int) -> dict | None:
        try:
            payload = await self.client.events(station_id, after)
        except BridgeError:
            return None
        cursor = payload.get("cursor")
        rows = payload.get("events")
        if type(cursor) is not int or cursor < after or not isinstance(rows, list) or bool(rows) != (cursor > after):
            return None
        events = []
        for row in rows:
            if not isinstance(row, dict) or not isinstance(row.get("stage"), str) or not isinstance(row.get("state"), str):
                return None
            duration = row.get("duration_ms")
            events.append({"stage": row["stage"][:40], "state": row["state"][:40],
                           "duration_ms": duration if type(duration) is int and duration >= 0 else None})
        return {"cursor": cursor, "events": events}

    async def _async_update_data(self) -> dict[int, dict]:
        results = await asyncio.gather(*(
            self._fetch(station_id, self._snapshots.get(station_id, {}).get("cursor", 0))
            for station_id in self.station_ids
        ))
        now = monotonic()
        current = {}
        for station_id, result in zip(self.station_ids, results):
            if result is None:
                self._live.discard(station_id)
                continue
            if result["events"]:
                self._active_until = now + EVENTS_ACTIVE_WINDOW_SECONDS
            previous = self._snapshots.get(station_id, {}).get("events", [])
            snapshot = {"cursor": result["cursor"], "events": (previous + result["events"])[-8:]}
            self._snapshots[station_id] = current[station_id] = snapshot
            # First successful poll (also after an error) is a baseline, not a replay.
            if (
                station_id in self._live
                and (entry := self.config_entry) is not None
                and entry.state is ConfigEntryState.LOADED
                and result["events"]
            ):
                async_publish_activity(self.hass, entry, station_id, result["events"])
            self._live.add(station_id)
        self.update_interval = timedelta(seconds=EVENTS_ACTIVE_SECONDS if now < self._active_until else EVENTS_IDLE_SECONDS)
        if self.station_ids and not current:
            raise UpdateFailed("события станций недоступны")
        return current
