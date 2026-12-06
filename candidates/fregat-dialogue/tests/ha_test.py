"""Synthetic unit tests; do not import/run HA Core."""

import asyncio
import importlib
import json
from pathlib import Path
import secrets
import sys
from types import ModuleType, SimpleNamespace

import aiohttp
from aiohttp import web
import pytest

_path = Path(__file__).resolve().parents[1] / "out" / "ha" / "station_llm"
_package = ModuleType("station_llm")
_package.__path__ = [str(_path)]
sys.modules["station_llm"] = _package
bridge = importlib.import_module("station_llm.bridge")
OLD = "synthetic-old-credential"
DIALOGUE = secrets.token_hex(32)


def snapshot(**extra):
    return {"station_id": 10, "source": "voice_audit", "openclaw_final": None,
            "heard": [{"ts_ms": 1, "text": "фраза", "tool": "hidden"}], "speech": [], **extra}


@pytest.mark.asyncio
async def test_fixed_route_tls_bound_no_redirects_and_strict_projection():
    payload = snapshot(audit="do not send", token="do not send")

    class Response:
        status = 200
        content_type = "application/json"
        content = None

        async def __aenter__(self):
            return self

        async def __aexit__(self, *_):
            pass

        @property
        def content(self):
            async def iter_chunked(_):
                yield json.dumps(payload).encode() if not isinstance(payload, bytes) else payload
            return SimpleNamespace(iter_chunked=iter_chunked)

    response = Response()

    class Session:
        def request(self, method, url, **kwargs):
            assert method == "GET" and url == "https://synthetic/v1/stations/10/dialogue"
            assert kwargs["ssl"] is pinned and kwargs["allow_redirects"] is False
            assert kwargs["timeout"].total == 6 and kwargs["headers"]["authorization"] == f"Bearer {DIALOGUE}"
            assert OLD not in str(kwargs["headers"])
            return response

    pinned = object()
    client = bridge.BridgeClient.__new__(bridge.BridgeClient)
    client._base, client._session, client._ssl, client._token = "https://synthetic", Session(), pinned, OLD
    assert await client.dialogue(10, DIALOGUE) == snapshot(heard=[{"ts_ms": 1, "text": "фраза"}])
    for bad in (snapshot(station_id=1), snapshot(openclaw_final="fake"), snapshot(heard=[{}] * 6),
                snapshot(heard=[{"ts_ms": True, "text": "bad"}]), b"{" * 48_001, b"not json",
                snapshot(heard=[{"ts_ms": 1, "text": "\ud800"}]),
                *(snapshot(heard=[{"ts_ms": 1, "text": f"private {token}"}]) for token in (OLD, DIALOGUE))):
        payload = bad
        with pytest.raises(bridge.BridgeApiError, match="неверный ответ адаптера"):
            await client.dialogue(10, DIALOGUE)
    with pytest.raises(bridge.BridgeApiError, match="неверный id"):
        await client.dialogue(True, DIALOGUE)
    response.status = 302
    with pytest.raises(bridge.BridgeApiError, match="голосовой аудит недоступен"):
        await client.dialogue(10, DIALOGUE)
    for token in (None, "", OLD):
        with pytest.raises(bridge.BridgeApiError) as err:
            await client.dialogue(10, token)
        assert err.value.status == 403
    client._token = DIALOGUE
    with pytest.raises(bridge.BridgeApiError) as err:
        await client.dialogue(10, DIALOGUE)
    assert err.value.status == 403
    client._token = OLD
    client._session = SimpleNamespace(request=lambda *args, **kwargs: (_ for _ in ()).throw(aiohttp.ClientConnectionError("private")))
    with pytest.raises(bridge.BridgeConnectionError, match="адаптер недоступен"):
        await client.dialogue(10, DIALOGUE)


@pytest.mark.asyncio
async def test_admin_auth_scope_station_and_reload_without_event_bus(monkeypatch, tmp_path, caplog):
    key = "hass_user"
    loaded = object()

    def require_admin(method):
        async def guarded(self, request, *args):
            if not request[key].is_admin:
                raise web.HTTPUnauthorized
            return await method(self, request, *args)
        return guarded

    fake_modules = {
        "homeassistant": {}, "homeassistant.components": {}, "homeassistant.components.http": {"require_admin": require_admin},
        "homeassistant.components.http.const": {"KEY_HASS_USER": key},
        "homeassistant.config_entries": {"ConfigEntryState": SimpleNamespace(LOADED=loaded)},
        "homeassistant.helpers": {}, "homeassistant.helpers.http": {"HomeAssistantView": object},
    }
    for name, members in fake_modules.items():
        m = ModuleType(name)
        m.__dict__.update(members)
        monkeypatch.setitem(sys.modules, name, m)
    module = importlib.import_module("station_llm.dialogue_view")
    secret_file = tmp_path / "file"
    monkeypatch.setattr(module, "_SECRET_FILE", secret_file)
    requested = []
    waiting = asyncio.Event()
    done = asyncio.Event()

    async def read(station, token):
        assert token == DIALOGUE
        requested.append(station)
        waiting.set()
        await done.wait()
        return snapshot(heard=[])

    coordinator = SimpleNamespace(station_ids=(10,), scopes=set(), client=SimpleNamespace(dialogue=read))
    entry = SimpleNamespace(domain="station_llm", runtime_data=coordinator, state=loaded)
    hass = SimpleNamespace(config_entries=SimpleNamespace(async_get_entry=lambda e: entry if e == "entry" else None),
                           async_add_executor_job=asyncio.to_thread)
    view = module.DialogueView(hass)

    class Request(dict):
        query_string = ""
    admin = SimpleNamespace(is_admin=False)
    request = Request({key: admin})
    assert view.requires_auth is True
    with pytest.raises(web.HTTPUnauthorized):
        await view.get(request, "entry", "10")
    admin.is_admin = True
    assert (await view.get(request, "entry", "10")).status == 403
    coordinator.scopes.add("dialogue.read")
    assert (await view.get(request, "other", "10")).status == 403
    assert (await view.get(request, "entry", "2")).status == 403
    assert (await view.get(request, "entry", "010")).status == 400
    assert (await view.get(request, "entry", "10")).status == 403
    secret_file.write_text(DIALOGUE + "\n")
    secret_file.chmod(0o644)
    assert (await view.get(request, "entry", "10")).status == 403
    assert requested == []
    secret_file.chmod(0o400)
    task = asyncio.create_task(view.get(request, "entry", "10"))
    await asyncio.wait_for(waiting.wait(), 1)
    assert (await view.get(request, "entry", "10")).status == 429
    entry.state = object()
    done.set()
    assert (await task).status == 403
    entry.state = loaded
    response = await view.get(request, "entry", "10")
    assert response.status == 200 and response.headers["Cache-Control"] == "no-store, private"
    assert json.loads(response.body) == snapshot(heard=[])

    async def fails(*_):
        raise bridge.BridgeApiError(f"synthetic private payload {OLD} {DIALOGUE}")
    coordinator.client.dialogue = fails
    response = await view.get(request, "entry", "10")
    assert response.status == 503 and not response.body
    assert OLD not in caplog.text and DIALOGUE not in caplog.text
    secret_file.unlink()
    assert (await view.get(request, "entry", "10")).status == 403
