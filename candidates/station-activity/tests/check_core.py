"""Exercise the candidate over the real Core bus, Recorder and Activity websocket."""

import asyncio
from datetime import datetime, timedelta, timezone
from importlib.metadata import version
import json
import logging
import os
import sys
import tempfile
from types import MappingProxyType
from unittest.mock import patch

import aiohttp
from homeassistant import bootstrap, loader
from homeassistant.auth.const import GROUP_ID_ADMIN
from homeassistant.config_entries import ConfigEntry, ConfigEntryState, SOURCE_USER
from homeassistant.const import __version__ as core_version
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers import device_registry as dr


async def check(config_dir, excluded):
    hass = HomeAssistant(config_dir)
    hass.config.skip_pip = True
    loader.async_setup(hass)
    config = {
        "http": {"server_host": "127.0.0.1", "server_port": 8123},
        "logbook": {},
        "recorder": {"exclude": {"event_types": ["station_llm_activity"]}} if excluded else {},
    }
    # Loopback-only container: use a normal aiohttp resolver instead of HA mDNS.
    class LoopbackResolver(aiohttp.ThreadedResolver):
        real_close = aiohttp.ThreadedResolver.close

    with patch("homeassistant.helpers.aiohttp_client._async_make_resolver", lambda _: LoopbackResolver()):
        assert await bootstrap.async_from_config_dict(config, hass) is hass
        await hass.async_start()
    try:
        await exercise(hass, excluded)
    finally:
        await hass.async_stop(force=True)


async def exercise(hass, excluded):
    from custom_components.station_llm.bridge import BridgeError
    from custom_components.station_llm.logbook import EVENT_TYPE, async_publish_activity

    hidden = "SYNTHETIC_TURN_TRANSCRIPT_OR_RAW_ERROR"

    def row(stage, state):
        return {"stage": stage, "state": state, "text": hidden, "prompt": hidden,
                "error": hidden, "turn_id": hidden, "duration_ms": 1234}

    stations = (1, 2, 10, 99)
    ledger = {sid: [(1, row("asr", "completed"))] for sid in stations}
    broken = {}

    class Bridge:
        def __init__(self, *args, **kwargs):
            pass

        async def describe(self):
            return {"bridge_id": "station-llm", "scopes": ["events.read"]}

        async def stations(self):
            return {"available": True, "stations": [{"id": i} for i in stations]}

        async def events(self, sid, after):
            if sid in broken:
                result = broken[sid]
                if isinstance(result, Exception):
                    raise result
                return result
            tail = [(n, event) for n, event in ledger[sid] if n > after]
            return {"cursor": tail[-1][0] if tail else after, "events": [event for _, event in tail]}

    entry = ConfigEntry(
        data={"host": "fixture", "token": "fixture"}, discovery_keys=MappingProxyType({}),
        domain="station_llm", minor_version=1, options=None,
        pref_disable_new_entities=None, pref_disable_polling=None,
        source=SOURCE_USER, title="Fixture", unique_id="station-llm", version=1,
        subentries_data=[{"subentry_type": "station", "title": str(i), "unique_id": str(i),
                          "data": {"station_id": i}} for i in stations],
    )
    fired = []

    @callback
    def record(event):
        fired.append(dict(event.data))

    hass.bus.async_listen(EVENT_TYPE, record)
    with patch("custom_components.station_llm.BridgeClient", Bridge):
        await hass.config_entries.async_add(entry)
        await hass.async_block_till_done()
        assert entry.state is ConfigEntryState.LOADED, (entry.state, entry.reason)
        assert not fired, fired  # baseline history isn't emitted
        registry = dr.async_get(hass)
        ids = {i: registry.async_get_device_by_identifier((entry.domain, f"station-llm:{i}"), entry.entry_id).id
               for i in stations}
        user = await hass.auth.async_create_user("Fixture", group_ids=[GROUP_ID_ADMIN])
        refresh = await hass.auth.async_create_refresh_token(user, "http://127.0.0.1:8123/")
        token = hass.auth.async_create_access_token(refresh)
        async with aiohttp.ClientSession() as session, session.ws_connect("http://127.0.0.1:8123/api/websocket") as ws:
            async def recv():
                return await ws.receive_json(timeout=10)

            assert (await recv())["type"] == "auth_required"
            await ws.send_json({"type": "auth", "access_token": token})
            assert (await recv())["type"] == "auth_ok"
            start = (datetime.now(timezone.utc) - timedelta(minutes=1)).isoformat()
            await ws.send_json({"id": 1, "type": "logbook/event_stream", "device_ids": [ids[2]],
                                "entity_ids": ["sensor.unrelated"], "start_time": start})
            assert (await recv())["success"]
            for _ in range(2):
                assert (await recv())["event"]["events"] == []

            for i, stage, state in [(1, "asr", "completed"), (2, "tts", "executed"),
                                    (10, "tts", "unavailable"), (99, "asr", "completed")]:
                ledger[i].extend([(2, row(stage, state)), (3, row("agent", "started"))])
            await asyncio.gather(entry.runtime_data.events.async_refresh(), entry.runtime_data.events.async_refresh())
            expected = [{"device_id": ids[i], "kind": kind} for i, kind in
                        [(1, "recognition"), (2, "result"), (10, "result")]]
            assert fired == expected, fired
            stream = (await recv())["event"]["events"]
            assert len(stream) == 1, stream
            mark = stream[0]
            assert mark["domain"] == entry.domain and mark["message"] == "Получен итог обработки", mark
            assert mark["name"] == "Станции" and hidden not in json.dumps(stream), stream

            # A real Recorder flush, then the same device's historical half of Activity.
            from homeassistant.components.recorder import get_instance

            recorder = get_instance(hass)
            if commit := recorder.async_get_commit_future():
                await asyncio.wait_for(commit, 10)
            await ws.send_json({"id": 2, "type": "logbook/get_events", "device_ids": [ids[2]],
                                "start_time": start})
            history = await recv()
            assert history["id"] == 2 and history["success"], history
            assert [r["message"] for r in history["result"]] == ([] if excluded else [mark["message"]]), history

        async_publish_activity(hass, entry, 99, [row("asr", "completed")])
        broken[1] = {"cursor": 3, "events": [row("asr", "completed")]}  # replay
        broken[2] = BridgeError(hidden)
        broken[10] = {"cursor": 2, "events": [row("tts", "executed")]}  # rollback
        await entry.runtime_data.events.async_refresh()
        assert fired == expected
        broken.clear()
        for i in stations:
            ledger[i].append((4, row("asr", "completed")))
        await entry.runtime_data.events.async_refresh()  # new baseline for all broken stations
        assert fired == expected
        ledger[1].append((5, row("asr", "completed")))
        await entry.runtime_data.events.async_refresh()
        expected.append(expected[0])
        assert fired == expected

        registry.async_update_device(ids[1], disabled_by=dr.DeviceEntryDisabler.USER)
        ledger[1].append((6, row("asr", "completed")))
        await entry.runtime_data.events.async_refresh()
        assert fired == expected

        assert await hass.config_entries.async_reload(entry.entry_id)
        await hass.async_block_till_done()
        assert fired == expected  # new coordinator; no replay when HA restarts/reloads
        await entry.runtime_data.events.async_refresh()
        assert fired == expected
        ledger[2].append((5, row("tts", "rejected")))
        await entry.runtime_data.events.async_refresh()
        assert fired == [*expected, expected[1]]


if __name__ == "__main__":
    logging.basicConfig(level=logging.WARNING)
    assert core_version == "2026.11.3" and version("home-assistant-frontend") == "20261028.8"
    exclude_event = "--exclude" in sys.argv
    with tempfile.TemporaryDirectory() as work:
        os.symlink("/fixture/custom_components", f"{work}/custom_components")
        asyncio.run(check(work, exclude_event))
    print(f"Core {core_version}, frontend 20261028.8: Recorder event exclusion={exclude_event}: PASS")
