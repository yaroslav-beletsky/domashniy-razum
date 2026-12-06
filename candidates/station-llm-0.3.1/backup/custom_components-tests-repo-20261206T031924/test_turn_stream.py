"""Проверки границы HA без запуска Core и доступа к домашнему мосту."""

import asyncio
import importlib
import json
import sys
from types import ModuleType, SimpleNamespace

import probatio as vol
import pytest

from test_bridge_client import _client, bridge

EPOCH = "aabbccdd-1111-2222-3333-aabbccddeeff"


def test_call_schema_and_empty_epoch_reset():
    safe = {"station_id": 2, "seq": 1, "kind": "stage.failed", "code": "model_failed", "turn_id": EPOCH, "ts_ms": 1}
    def frame(**row):
        return bridge._turn_frame(2, [f"id: 2.{EPOCH}.1", "event: turn", f"data: {json.dumps(safe | row)}"])
    assert frame(call=1)["data"]["call"] == 1
    for fields in ({"call": 2**53}, {"call": True}, {"call": 1, "code": "internal_error"}):
        with pytest.raises(bridge.BridgeApiError):
            frame(**fields)
    reset = bridge._turn_frame(2, ["event: reset", 'data: {"station_id":2,"seq":0,"code":"cursor_reset"}'])
    assert "cursor" not in reset


async def test_bridge_stream_headers_schema_and_isolation():
    class Response:
        status = 200
        content_type = "text/event-stream"

        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc):
            pass

        @property
        async def content(self):
            for station in (2, 1):
                row = {"station_id": station, "seq": 1, "kind": "asr.received", "ts_ms": 1, "turn_id": EPOCH,
                       "answer": "must-not-pass", "meta": {"token": "must-not-pass"}}
                for line in (": keep-alive", "", f"id: {station}.{EPOCH}.1", "event: turn", f"data: {json.dumps(row)}", ""):
                    yield (line + "\n").encode()

    class Session:
        def request(self, method, url, **kwargs):
            assert method == "GET" and url.endswith("/v1/stations/2/turn-stream")
            assert kwargs["headers"]["authorization"].startswith("Bearer ")
            assert kwargs["headers"]["last-event-id"] == f"2.{EPOCH}.1"
            assert kwargs["timeout"].total is None and kwargs["allow_redirects"] is False
            assert kwargs["ssl"].check_hostname
            return Response()

    client = _client(lambda *_: None)
    client._session = Session()
    stream = client.turn_stream(2, f"2.{EPOCH}.1")
    assert await anext(stream) == {"type": "open"}
    assert await anext(stream) == {"type": "turn", "cursor": f"2.{EPOCH}.1",
                                   "data": {"station_id": 2, "seq": 1, "kind": "asr.received", "ts_ms": 1, "turn_id": EPOCH}}
    with pytest.raises(bridge.BridgeApiError):
        await anext(stream)


async def test_ha_subscription_has_admin_scope_entry_and_station_checks(monkeypatch):
    loaded = object()

    def command(schema):
        def decorate(func):
            func.schema = vol.Schema({vol.Required("id"): int}).extend(schema)
            return func
        return decorate

    def require_admin(func):
        async def checked(hass, connection, msg):
            if not connection.user.is_admin:
                connection.send_error(msg["id"], "unauthorized", "")
                return
            return await func(hass, connection, msg)
        return checked

    components = ModuleType("homeassistant.components")
    components.websocket_api = SimpleNamespace(websocket_command=command, require_admin=require_admin, async_response=lambda f: f)
    config_entries = ModuleType("homeassistant.config_entries")
    config_entries.ConfigEntryState = SimpleNamespace(LOADED=loaded)
    monkeypatch.setitem(sys.modules, "homeassistant.components", components)
    monkeypatch.setitem(sys.modules, "homeassistant.config_entries", config_entries)
    ws = importlib.import_module("station_llm.turn_ws")
    try:
        class Connection:
            def __init__(self):
                self.user = SimpleNamespace(is_admin=False)
                self.subscriptions = {}
                self.events = []

            def send_error(self, _, code, text):
                self.events.append(code)

            def send_event(self, _, item):
                self.events.append(item)

            def send_result(self, _):
                self.events.append("started")

        requested = []
        emitted = asyncio.Event()
        stopped = asyncio.Event()

        async def stream(station, cursor):
            requested.append((station, cursor))
            try:
                yield {"type": "reset", "data": {"seq": 10, "station_id": station, "code": "cursor_expired"}}
                emitted.set()
                await asyncio.Future()
            finally:
                stopped.set()

        coordinator = SimpleNamespace(station_ids=(2,), scopes=frozenset(), client=SimpleNamespace(turn_stream=stream))
        tasks = []

        def schedule(_hass, coro, name, eager_start):
            task = asyncio.create_task(coro, name=name)
            tasks.append(task)
            return task

        entry = SimpleNamespace(domain="station_llm", state=loaded, runtime_data=coordinator, async_create_background_task=schedule)
        hass = SimpleNamespace(data={"station_llm": {}}, config_entries=SimpleNamespace(async_get_entry=lambda key: entry if key == "fixture" else None))
        connection = Connection()
        msg = ws.subscribe.schema({"id": 1, "type": "station_llm/turn_stream", "entry_id": "fixture", "station_id": 2, "cursor": f"2.{EPOCH}.1"})
        await ws.subscribe(hass, connection, msg)
        assert connection.events.pop() == "unauthorized"
        connection.user.is_admin = True
        await ws.subscribe(hass, connection, msg)
        assert connection.events.pop() == "forbidden"
        coordinator.scopes = frozenset({"turns.read"})
        await ws.subscribe(hass, connection, {**msg, "station_id": 1})
        await ws.subscribe(hass, connection, {**msg, "entry_id": "not-found"})
        assert connection.events == ["forbidden", "forbidden"] and requested == []
        await ws.subscribe(hass, connection, msg)
        await asyncio.wait_for(emitted.wait(), 1)
        assert requested == [(2, msg["cursor"])] and connection.events[-2] == "started"
        assert connection.events[-1]["type"] == "reset"
        connection.subscriptions.pop(1)  # unsubscribe table already removed during unload
        await ws.stop_entry_streams(hass, "fixture")
        await asyncio.wait_for(stopped.wait(), 1)
        await asyncio.gather(*tasks, return_exceptions=True)
        await asyncio.sleep(0)  # let the task's done callback release the connection slot
        assert hass.data["station_llm"]["turn_stream_connections"] == {}
        await ws.subscribe(hass, connection, {**msg, "id": 2})
        await ws.stop_entry_streams(hass, "fixture")
        assert hass.data["station_llm"]["turn_stream_connections"] == {} and not connection.subscriptions
    finally:
        sys.modules.pop("station_llm.turn_ws", None)
        vars(sys.modules["station_llm"]).pop("turn_ws", None)
