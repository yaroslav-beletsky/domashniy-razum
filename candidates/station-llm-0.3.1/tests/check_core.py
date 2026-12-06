"""Exercise voice selection, reply wait and Activity together on real HA Core, offline."""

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
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers import device_registry as dr
from homeassistant.helpers import entity_platform as ep
from homeassistant.helpers import entity_registry as er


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
    from custom_components.station_llm.bridge import BridgeApiError, BridgeClient, BridgeConnectionError, BridgeError
    from custom_components.station_llm.logbook import EVENT_TYPE, async_publish_activity
    from homeassistant.helpers.translation import async_get_translations

    hidden = "SYNTHETIC_TURN_TRANSCRIPT_OR_RAW_ERROR"

    def row(stage, state):
        return {"stage": stage, "state": state, "text": hidden, "prompt": hidden,
                "error": hidden, "turn_id": hidden, "duration_ms": 1234}

    stations = (1, 2, 10, 99)
    ledger = {sid: [(1, row("asr", "completed"))] for sid in stations}
    broken = {}
    options = {1: "jane", 2: "default", 10: "inherit"}
    posts = []
    scopes = ["events.read", "voice.read", "voice.set"]
    voice_offline = set()
    voice_error = None  # typed answer of the adapter to a voice write
    unsupported = set()  # stations whose panel declared voice_control: "unsupported"
    capability = {}  # raw voice documents that replace the default capability answer
    stations_down = []  # the adapter doesn't answer the station list
    # Reply wait: one override per station; station 2 gets no limit from the adapter.
    budget = {1: 15, 10: None}
    budget_missing = {2}
    budget_reject = None  # adapter's error on write
    budget_unconfirmed = set()  # 2xx that doesn't confirm the requested value
    patches = []
    logged = []
    # Last activity: the adapter returns an ISO string; station 2 has no timezone in it.
    last_seen = {10: {"at": "2026-12-05T21:03:37.189Z", "source": "bridge", "event": "bridge.turn"},
                 2: {"at": "2026-12-05T21:03:37"}}

    class Capture(logging.Handler):
        def emit(self, record):
            logged.append(record)

    def budget_doc(sid):
        override = budget[sid]
        return {"station_id": sid, "default_s": 12, "override_s": override,
                "effective_s": 12 if override is None else override, "min_s": 8, "max_s": 24, "step_s": 1}

    class Bridge:
        voice = BridgeClient.voice
        voice_budget = BridgeClient.voice_budget

        def __init__(self, *args, **kwargs):
            pass

        async def describe(self):
            return {"bridge_id": "station-llm", "scopes": scopes, "voice_stations": [1, 2, 10, True, "99", 999]}

        async def stations(self):
            if stations_down:
                raise stations_down[0]
            return {"available": True, "stations": [{"id": i, **({"last_activity": last_seen[i]} if i in last_seen else {})} for i in stations]}

        async def catalog(self):
            return {"voices": [{"id": i} for i in ["jane", "jane@good", "jane", "../bad", "default", "oksana"]]}

        async def _request(self, method, path, body, *, allow_unsupported, timeout=8, allow_redirects):
            assert not allow_redirects and not allow_unsupported
            sid = int(path.split("/")[3])
            if path.endswith("/voice-budget"):
                assert path == f"/v1/stations/{sid}/voice-budget" and timeout == 8
                if method == "PATCH":
                    assert body.keys() == {"override_s"}
                    patches.append((sid, body))
                    if budget_reject is not None:
                        raise budget_reject
                    if sid in budget_unconfirmed:
                        return {**budget_doc(sid), "override_s": 13}
                    budget[sid] = body["override_s"]
                else:
                    assert method == "GET" and body is None
                if sid in budget_missing:
                    raise BridgeError(hidden)
                return budget_doc(sid)
            assert path == f"/v1/stations/{sid}/voice" and sid in options
            assert timeout == (55 if method == "POST" else 20)
            if sid in voice_offline:
                raise BridgeError(hidden)
            if sid in capability:
                return capability[sid]
            if sid in unsupported:
                if method == "POST":
                    raise BridgeApiError(hidden, 409, code="voice_control_unsupported")
                assert body is None
                return {"station": sid, "voice_control": "unsupported", "reason": "bridge_has_no_voice_control"}
            if method == "POST":
                posts.append((sid, body))
                if voice_error is not None:
                    raise voice_error
                if sid == 2:
                    # A 2xx without the requested option is not a confirmation.
                    return {"station": sid, "option": "inherit", "voice": "jane"}
                options[sid] = body["voice"]
            else:
                assert method == "GET" and body is None
            value = options[sid]
            return {"station": sid, "option": value, "voice": "oksana" if value == "inherit" else value}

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
    logging.getLogger().addHandler(Capture(level=logging.ERROR))
    with patch("custom_components.station_llm.BridgeClient", Bridge):
        await hass.config_entries.async_add(entry)
        await hass.async_block_till_done()
        assert entry.state is ConfigEntryState.LOADED, (entry.state, entry.reason)
        assert not fired, fired  # baseline history isn't emitted
        if "--oksana-labels" in sys.argv:
            for language, labels in (
                ("ru", {"oksana": "Оксана", "default": "По умолчанию у синтезатора", "inherit": "Как у агента"}),
                ("en", {"oksana": "Oksana", "default": "Synthesizer default", "inherit": "Follow agent"}),
            ):
                translations = await async_get_translations(hass, language, "entity", ["station_llm"])
                for key, label in labels.items():
                    assert translations[f"component.station_llm.entity.select.station_voice.state.{key}"] == label
        registry = dr.async_get(hass)
        ids = {i: registry.async_get_device_by_identifier((entry.domain, f"station-llm:{i}"), entry.entry_id).id
               for i in stations}
        assert entry.runtime_data.voice_station_ids == {1, 2, 10}
        entities = er.async_get(hass)
        selects = {i: entities.async_get_entity_id("select", entry.domain, f"station-llm:{i}:voice_select") for i in stations}
        assert selects[99] is None
        for i in options:
            entity = entities.async_get(selects[i])
            assert entity.device_id == ids[i]
            assert entry.subentries[entity.config_subentry_id].data["station_id"] == i
            state = hass.states.get(selects[i])
            assert state.state == options[i]
            assert list(state.attributes["options"]) == ["inherit", "default", "jane", "jane@good", "oksana"]
        assert not posts  # setup and the initial reads don't migrate any existing voice
        assert hass.states.get(selects[10]).state == "inherit"
        assert hass.states.get(selects[10]).attributes["effective_voice"] == "oksana"

        async def choose(sid, option):
            await hass.services.async_call("select", "select_option", {"option": option, "entity_id": selects[sid]}, blocking=True)
            await hass.async_block_till_done()

        async def set_wait(sid, value):
            await hass.services.async_call("number", "set_value", {"value": value, "entity_id": numbers[sid]}, blocking=True)
            await hass.async_block_till_done()

        async def reset_wait(sid):
            await hass.services.async_call("button", "press", {"entity_id": resets[sid]}, blocking=True)
            await hass.async_block_till_done()

        async def refused(call, text, *, contains=False):
            try:
                await call()
            except HomeAssistantError as err:
                assert (text in str(err) if contains else str(err) == text) and hidden not in str(err), str(err)
            else:
                raise AssertionError(f"refused write was accepted: {text}")

        numbers = {i: entities.async_get_entity_id("number", entry.domain, f"station-llm:{i}:voice_budget") for i in stations}
        resets = {i: entities.async_get_entity_id("button", entry.domain, f"station-llm:{i}:voice_budget_reset") for i in stations}
        assert numbers[99] is None and resets[99] is None
        for i in options:
            for entity_id in (numbers[i], resets[i]):
                entity = entities.async_get(entity_id)
                assert entity.device_id == ids[i]
                assert entry.subentries[entity.config_subentry_id].data["station_id"] == i
        first, tenth = hass.states.get(numbers[1]), hass.states.get(numbers[10])
        assert first.name == "Станция 1 Время ожидания ответа" and tenth.attributes["unit_of_measurement"] == "s"
        assert (float(first.state), first.attributes["override_s"], first.attributes["default_s"]) == (15.0, 15, 12)
        assert (float(tenth.state), tenth.attributes["override_s"], tenth.attributes["default_s"]) == (12.0, None, 12)
        assert (float(first.attributes["min"]), float(first.attributes["max"]), float(first.attributes["step"])) == (8.0, 24.0, 1.0)
        assert first.attributes["bridge_id"] == "station-llm" and first.attributes["station_id"] == 1
        last_press = hass.states.get(resets[10]).state
        # Station 2 got no limit from the adapter: both entities exist and are honestly unavailable.
        assert hass.states.get(numbers[2]).state == "unavailable"
        assert hass.states.get(resets[2]).state == "unavailable"
        second = hass.states.get(numbers[2])
        # No limit from the adapter: the bounds are those of the contract, not a gap, and no stale limit is shown.
        assert (float(second.attributes["min"]), float(second.attributes["max"]), float(second.attributes["step"])) == (8.0, 24.0, 1.0)
        assert "override_s" not in second.attributes and "default_s" not in second.attributes
        assert entities.async_get(numbers[2]).capabilities["min"] == 8
        assert not patches  # reads and setup never write

        await set_wait(1, 20)
        assert patches == [(1, {"override_s": 20})]
        assert float(hass.states.get(numbers[1]).state) == 20 and hass.states.get(numbers[1]).attributes["override_s"] == 20
        await set_wait(10, 9)
        await reset_wait(10)
        assert patches[1:] == [(10, {"override_s": 9}), (10, {"override_s": None})]
        assert float(hass.states.get(numbers[10]).state) == 12 and hass.states.get(numbers[10]).attributes["override_s"] is None
        assert hass.states.get(resets[10]).state != last_press  # the reset is stamped as the last press
        # Out of range: Core refuses by the published bounds; fractional: the entity refuses. The adapter isn't called.
        for value in (7, 25):
            await refused(lambda: set_wait(10, value), "outside valid range 8 - 24", contains=True)
        await refused(lambda: set_wait(10, 12.5), "Время ожидания недоступно")
        assert len(patches) == 3
        # The adapter refused or didn't confirm: a short reason, the value stays as it was.
        budget_reject = BridgeApiError("запись выключена", 403)
        await refused(lambda: set_wait(10, 9), "Лимит ожидания недоступен")
        budget_reject = BridgeError(hidden)
        await refused(lambda: set_wait(10, 9), "Лимит ожидания недоступен")
        budget_reject = None
        budget_unconfirmed.add(10)
        await refused(lambda: set_wait(10, 9), "Лимит ожидания недоступен")
        budget_unconfirmed.clear()
        assert float(hass.states.get(numbers[10]).state) == 12
        # The adapter stopped returning the limit: unavailable, not an exception in the state write.
        budget_missing.add(10)
        await entry.runtime_data.async_refresh()
        await hass.async_block_till_done()
        assert hass.states.get(numbers[10]).state == "unavailable"
        assert hass.states.get(resets[10]).state == "unavailable"
        # Core drops a service call to an unavailable entity before the integration sees it.
        sent = len(patches)
        await reset_wait(10)
        await set_wait(10, 9)
        assert len(patches) == sent
        # The entities' own guard holds too, if a write ever reaches them stale.
        live = [e for platform in ep.async_get_platforms(hass, "station_llm") for e in platform.entities.values()]
        for entity_id, write in ((resets[10], lambda e: e.async_press()), (numbers[10], lambda e: e.async_set_native_value(9))):
            target = next(e for e in live if e.entity_id == entity_id)
            try:
                await write(target)
            except HomeAssistantError as err:
                assert str(err) == "Время ожидания недоступно", str(err)
            else:
                raise AssertionError(f"a write on an unavailable entity was accepted: {entity_id}")
        assert len(patches) == sent
        budget_missing.remove(10)
        await entry.runtime_data.async_refresh()
        await hass.async_block_till_done()
        assert float(hass.states.get(numbers[10]).state) == 12
        budget_missing.add(1)
        await entry.runtime_data.async_refresh()
        assert float(hass.states.get(numbers[10]).state) == 12 and hass.states.get(numbers[1]).state == "unavailable"
        budget_missing.remove(1)
        await entry.runtime_data.async_refresh()
        assert float(hass.states.get(numbers[1]).state) == 20

        # Last activity: a timestamp sensor hands Core a datetime, never the adapter's raw string.
        seen = {i: entities.async_get_entity_id("sensor", entry.domain, f"station-llm:{i}:last_activity") for i in stations}
        tenth = hass.states.get(seen[10])
        assert tenth.state == "2026-12-05T21:03:37+00:00", tenth.state
        assert (tenth.attributes["source"], tenth.attributes["event"]) == ("bridge", "bridge.turn")
        assert hass.states.get(seen[2]).state == "unknown"  # no timezone: not a moment in time
        assert hass.states.get(seen[1]).state == "unknown"  # no activity yet

        await choose(10, "oksana")
        assert hass.states.get(selects[10]).state == "oksana"
        assert hass.states.get(selects[10]).attributes["effective_voice"] == "oksana"
        await entry.runtime_data.async_refresh()
        assert hass.states.get(selects[10]).state == "oksana"
        assert hass.states.get(selects[2]).state == "default"
        await choose(10, "default")
        assert hass.states.get(selects[10]).state == "default"
        await choose(10, "inherit")
        assert hass.states.get(selects[10]).state == "inherit"
        await choose(10, "jane@good")
        assert hass.states.get(selects[10]).state == "jane@good"
        assert hass.states.get(selects[1]).state == "jane"
        try:
            await choose(2, "jane")
        except HomeAssistantError as err:
            assert "не подтвердила" in str(err) and hidden not in str(err)
        else:
            raise AssertionError("unconfirmed voice update was accepted")
        assert hass.states.get(selects[2]).state == "default"
        assert posts == [(10, {"voice": v}) for v in ("oksana", "default", "inherit", "jane@good")] + [(2, {"voice": "jane"})]
        # Typed answers of the adapter become short reasons; raw text never leaks, the choice stays.
        for error, text in (
            (BridgeApiError(hidden, 502, code="voice_write_rejected"), "Колонка не приняла голос"),
            (BridgeApiError(hidden, 409, code="voice_unconfirmed"), "Выбор не подтверждён"),
            (BridgeApiError(hidden, 403), "Панель не подтвердила смену голоса. Проверьте текущее значение"),
            (BridgeConnectionError("адаптер не ответил вовремя"), "Колонка не ответила вовремя"),
            (BridgeConnectionError(hidden), "Адаптер недоступен"),
            (BridgeError(hidden), "Панель не подтвердила смену голоса. Проверьте текущее значение"),
        ):
            voice_error = error
            await refused(lambda: choose(10, "jane"), text)
            assert hass.states.get(selects[10]).state == "jane@good"
        voice_error = None

        # «Не поддерживается»: the panel declared the capability for station 10.
        from custom_components.station_llm.select import VoiceSelect

        reason = "bridge_has_no_voice_control"
        unsupported.add(10)
        await entry.runtime_data.async_refresh()
        await hass.async_block_till_done()
        voice_key = "station-llm:10:voice_select"
        control = "station-llm:10:voice_control"
        # The choice is withdrawn from the registry and from the states, not left «unavailable».
        assert entities.async_get(selects[10]) is None and hass.states.get(selects[10]) is None
        assert entities.async_get_entity_id("select", entry.domain, voice_key) is None
        assert not [e for p in ep.async_get_platforms(hass, "station_llm") if p.domain == "select" for e in p.entities.values() if e.unique_id == voice_key]
        registered = entities.async_get(entities.async_get_entity_id("sensor", entry.domain, control))
        assert registered.device_id == ids[10] and entry.subentries[registered.config_subentry_id].data["station_id"] == 10
        state = hass.states.get(registered.entity_id)
        # The state is the raw vocabulary word; the UI translates it. The name follows the language of the instance.
        label = "Смена голоса" if hass.config.language == "ru" else "Voice change"
        assert state.state == "unsupported" and state.name == f"Станция 10 {label}", (state.state, state.name)
        assert (state.attributes["reason"], state.attributes["station_id"]) == (reason, 10)
        for language, name, label in (("ru", "Смена голоса", "Не поддерживается"), ("en", "Voice change", "Unsupported")):
            translations = await async_get_translations(hass, language, "entity", ["station_llm"])
            assert translations[f"component.station_llm.entity.sensor.voice_control.name"] == name
            assert translations[f"component.station_llm.entity.sensor.voice_control.state.unsupported"] == label
        # Stations 1 and 2 are untouched: the same choices, no diagnostic state.
        for i in (1, 2):
            assert entities.async_get_entity_id("sensor", entry.domain, f"station-llm:{i}:voice_control") is None
            assert hass.states.get(selects[i]).state == options[i]
        # The reply wait is a separate route of the adapter: it stays with the station.
        assert float(hass.states.get(numbers[10]).state) == 12 and hass.states.get(resets[10]).state != "unavailable"
        assert hass.states.get(seen[10]).state == "2026-12-05T21:03:37+00:00"  # the rest of the device is intact
        sent = len(posts)
        # A write to the withdrawn choice goes nowhere: Core drops the call before the integration sees it.
        await choose(10, "jane")
        await hass.async_block_till_done()
        assert len(posts) == sent and hass.states.get(selects[10]) is None
        # The entity's own guard holds too, if a write ever reaches it stale.
        try:
            await VoiceSelect(entry.runtime_data, entry.unique_id, 10).async_select_option("jane")
        except HomeAssistantError as err:
            assert str(err) == "Смена голоса не поддерживается на этой колонке", str(err)
        else:
            raise AssertionError("a write on an unsupported station was accepted")
        # A choice that still exists while the adapter already answers «unsupported»: a short reason.
        voice_error = BridgeApiError(hidden, 409, code="voice_control_unsupported")
        await refused(lambda: choose(2, "jane"), "Смена голоса не поддерживается на этой колонке")
        voice_error = None
        assert hass.states.get(selects[2]).state == "default"
        assert len(posts) == sent + 1  # only the attempt on station 2 reached the adapter
        # The capability document is read strictly: another station, or a write answered with it, isn't a capability.
        client = entry.runtime_data.client
        for wrong in ({"station": 11, "voice_control": "unsupported", "reason": reason},
                      {"voice_control": "unsupported", "reason": reason}):
            capability[10] = wrong
            for call in (client.voice(10), client.voice(10, "jane")):
                try:
                    await call
                except BridgeApiError as err:
                    assert hidden not in str(err), str(err)
                else:
                    raise AssertionError(f"a foreign capability document was accepted: {wrong}")
        capability[10] = {"station": 10, "voice_control": "unsupported", "reason": hidden}
        document = await client.voice(10)
        assert document == {"station": 10, "voice_control": "unsupported", "reason": None}, document
        capability.clear()

        # The adapter is unavailable: «no link», not «Не поддерживается»; nothing is flipped.
        stations_down.append(BridgeConnectionError(hidden))
        await entry.runtime_data.async_refresh()
        assert hass.states.get(registered.entity_id).state == "unavailable"
        assert hass.states.get(seen[10]).state == "unavailable"
        # The coordinator's own line about the outage, without raw text; nothing else is logged for it.
        outages = [r.getMessage() for r in logged if "Error fetching station_llm data" in r.getMessage()]
        assert outages == ["Error fetching station_llm data: адаптер недоступен"], outages
        logged[:] = [r for r in logged if "Error fetching station_llm data" not in r.getMessage()]
        stations_down.clear()
        await entry.runtime_data.async_refresh()
        assert hass.states.get(registered.entity_id).state == "unsupported"
        # The voice document alone is missing: the same, no claim without the panel's word.
        voice_offline.add(10)
        await entry.runtime_data.async_refresh()
        assert hass.states.get(registered.entity_id).state == "unavailable"
        assert entities.async_get(registered.entity_id) is not None
        assert entities.async_get_entity_id("select", entry.domain, voice_key) is None
        voice_offline.discard(10)
        await entry.runtime_data.async_refresh()
        assert hass.states.get(registered.entity_id).state == "unsupported"

        # The panel withdrew the capability: the choice returns to the same device and subentry.
        unsupported.discard(10)
        await entry.runtime_data.async_refresh()
        await hass.async_block_till_done()
        assert entities.async_get(registered.entity_id) is None and hass.states.get(registered.entity_id) is None
        assert entities.async_get_entity_id("sensor", entry.domain, control) is None
        select10 = entities.async_get_entity_id("select", entry.domain, voice_key)
        assert select10 is not None
        registered = entities.async_get(select10)
        assert registered.device_id == ids[10] and entry.subentries[registered.config_subentry_id].data["station_id"] == 10
        assert hass.states.get(select10).state == "jane@good"

        # The same at setup: the entry restarts with the capability in place, then without it.
        unsupported.add(10)
        assert await hass.config_entries.async_reload(entry.entry_id)
        await hass.async_block_till_done()
        assert entities.async_get(select10) is None and hass.states.get(select10) is None
        assert entities.async_get_entity_id("select", entry.domain, voice_key) is None
        control10 = entities.async_get_entity_id("sensor", entry.domain, control)
        assert hass.states.get(control10).state == "unsupported"
        assert float(hass.states.get(numbers[10]).state) == 12
        unsupported.discard(10)
        assert await hass.config_entries.async_reload(entry.entry_id)
        await hass.async_block_till_done()
        assert entities.async_get(control10) is None and hass.states.get(control10) is None
        assert entities.async_get_entity_id("sensor", entry.domain, control) is None
        assert hass.states.get(entities.async_get_entity_id("select", entry.domain, voice_key)).state == "jane@good"
        assert hass.states.get(seen[10]).state == "2026-12-05T21:03:37+00:00"
        await entry.runtime_data.async_refresh()  # a plain refresh after the restart changes nothing
        assert entities.async_get_entity_id("sensor", entry.domain, control) is None
        assert hass.states.get(entities.async_get_entity_id("select", entry.domain, voice_key)).state == "jane@good"

        voice_offline.add(1)
        await entry.runtime_data.async_refresh()
        assert hass.states.get(selects[1]).state == "unavailable"
        assert hass.states.get(selects[2]).state == "default"
        assert float(hass.states.get(numbers[1]).state) == 20  # the reply wait is a separate route: it is still read
        assert not fired  # voice changes alone do not generate recognition/result markers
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

        scopes.remove("voice.set")
        assert await hass.config_entries.async_reload(entry.entry_id)
        await hass.async_block_till_done()
        platforms = ep.async_get_platforms(hass, "station_llm")
        assert not any(platform.entities for platform in platforms if platform.domain in ("select", "number"))
        buttons = sorted(e.unique_id for platform in platforms if platform.domain == "button" for e in platform.entities.values())
        # Without voice.set: no reply-wait reset button. Station 1 is disabled by the user above, so it has no entities.
        assert buttons == sorted(f"station-llm:{i}:{key}" for i in stations if i != 1 for key in ("reboot", "restart_bridge")), buttons
        noise = [r.getMessage() for r in logged if "station_llm" in r.getMessage() or "min_s" in r.getMessage()]
        assert noise == [], noise
        assert hass.services.has_service("select", "select_option")
        assert fired == [*expected, expected[1]]


if __name__ == "__main__":
    logging.basicConfig(level=logging.WARNING)
    assert core_version == "2026.11.3" and version("home-assistant-frontend") == "20261028.8"
    exclude_event = "--exclude" in sys.argv
    with tempfile.TemporaryDirectory() as work:
        os.symlink("/fixture/custom_components", f"{work}/custom_components")
        sys.path.insert(0, work)
        asyncio.run(check(work, exclude_event))
    print(f"Core {core_version}, frontend 20261028.8: voice + reply wait + Activity, Recorder exclusion={exclude_event}: PASS")
