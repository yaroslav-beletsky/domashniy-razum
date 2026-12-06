"""Клиент адаптера на поддельном HTTP. Пакет homeassistant не нужен."""

from __future__ import annotations

import importlib
import json
import sys
import types
from pathlib import Path
from typing import Any

import aiohttp
import pytest

from fixtures import CA_PEM, TOKEN, describe_payload, stations_payload

_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(_ROOT))
_pkg = types.ModuleType("station_llm")
_pkg.__path__ = [str(_ROOT / "station_llm")]
sys.modules["station_llm"] = _pkg
bridge = importlib.import_module("station_llm.bridge")

BridgeApiError = bridge.BridgeApiError
BridgeAuthError = bridge.BridgeAuthError
BridgeClient = bridge.BridgeClient
BridgeConnectionError = bridge.BridgeConnectionError


class _Response:
    def __init__(self, status: int, payload: Any) -> None:
        self.status = status
        self._payload = payload

    async def json(self, content_type: str | None = None) -> Any:
        if isinstance(self._payload, Exception):
            raise self._payload
        return self._payload

    async def __aenter__(self) -> "_Response":
        return self

    async def __aexit__(self, *args: object) -> None:
        return None


class _Session:
    def __init__(self, handler) -> None:
        self.handler = handler

    def request(self, method: str, url: str, **kwargs: Any) -> _Response:
        status, payload = self.handler(method, url, kwargs.get("json"))
        return _Response(status, payload)


def _client(handler, token: str = TOKEN, host: str = "192.168.88.207", ca_pem: str = CA_PEM) -> BridgeClient:
    return BridgeClient(host, token, session=_Session(handler), ca_pem=ca_pem)


@pytest.mark.asyncio
async def test_describe_and_stations() -> None:
    def handler(method: str, url: str, body: Any):
        if url.endswith("/v1"):
            return 200, describe_payload()
        if url.endswith("/v1/stations") and method == "GET":
            return 200, stations_payload()
        return 404, {}

    described = await _client(handler).describe()
    stations = await _client(handler).stations()
    assert described["bridge_id"] == "station-llm-test"
    assert [row["id"] for row in stations["stations"]] == [1, 2, 10]


@pytest.mark.asyncio
async def test_invalid_token_is_a_clear_auth_error() -> None:
    client = _client(lambda *args: (401, {"error": {"message": "неверный токен адаптера"}}), token="wrong")
    with pytest.raises(BridgeAuthError, match="неверный токен"):
        await client.describe()


@pytest.mark.asyncio
async def test_unreachable_bridge_is_connection_error() -> None:
    class Broken(_Session):
        def request(self, method: str, url: str, **kwargs: Any):
            raise aiohttp.ClientConnectionError("down")

    client = BridgeClient("192.168.88.207", TOKEN, session=Broken(lambda *args: (200, {})), ca_pem=CA_PEM)
    with pytest.raises(BridgeConnectionError, match="недоступен"):
        await client.stations()


@pytest.mark.asyncio
async def test_register_sends_only_name_and_address() -> None:
    def handler(method: str, url: str, body: Any):
        assert method == "POST"
        assert set(body) == {"name", "address"}
        return 201, {"created": True, "station": {"id": 11, "device": "192.168.88.40-5555"}}

    result = await _client(handler).register("Кухня", "192.168.88.40")
    assert result["station"]["id"] == 11


@pytest.mark.asyncio
async def test_address_outside_lan_is_rejected_without_leaking_token() -> None:
    payload = {"error": {"message": "адрес вне домашней сети"}}
    client = _client(lambda *args: (400, payload))
    with pytest.raises(BridgeApiError, match="вне домашней") as caught:
        await client.register("Чужая", "10.0.0.5")
    assert caught.value.status == 400
    assert TOKEN not in str(caught.value)


@pytest.mark.asyncio
async def test_speech_test_has_no_text_and_no_target() -> None:
    seen: dict = {}

    def handler(method: str, url: str, body: Any):
        seen["body"] = body
        seen["url"] = url
        return 501, {"outcome": "unsupported"}

    result = await _client(handler).speech_test(10)
    assert seen["body"] == {}
    assert seen["url"].endswith("/v1/stations/10/speech-test")
    assert result["outcome"] == "unsupported"


@pytest.mark.asyncio
async def test_error_text_does_not_contain_the_token() -> None:
    client = _client(lambda *args: (500, {"error": {"message": "внутренняя ошибка"}}))
    with pytest.raises(BridgeApiError) as caught:
        await client.catalog()
    assert TOKEN not in str(caught.value)
    assert "Bearer" not in str(caught.value)


def test_empty_or_garbage_ca_is_not_stored() -> None:
    session = _Session(lambda *args: (200, {}))
    for pem in (
        "   ",
        None,
        "-----BEGIN CERTIFICATE-----\nnot-a-cert\n-----END CERTIFICATE-----\n",
        "-----BEGIN CERTIFICATE-----only-the-start",
        "мусор без маркеров",
        "",
    ):
        with pytest.raises(BridgeConnectionError, match="сертификат"):
            BridgeClient("192.168.88.207", TOKEN, session=session, ca_pem=pem)


def test_single_line_pem_loads_the_same_ca() -> None:
    folded = CA_PEM
    begin, rest = folded.split("-----BEGIN CERTIFICATE-----", 1)
    body, end = rest.split("-----END CERTIFICATE-----", 1)
    assert begin.strip() == "" and end.strip() == ""
    flat = "-----BEGIN CERTIFICATE-----" + "".join(body.split()) + "-----END CERTIFICATE-----"
    assert "\n" not in flat
    spaced = (
        "-----BEGIN CERTIFICATE----- "
        + " ".join("".join(body.split()))
        + " -----END CERTIFICATE-----"
    )
    clients = [
        _client(lambda *args: (200, {}), ca_pem=folded),
        _client(lambda *args: (200, {}), ca_pem=flat),
        _client(lambda *args: (200, {}), ca_pem=f"  {spaced}\n"),
    ]
    net = importlib.import_module("station_llm.net")
    normalized = {net.pinned_ca(pem) for pem in (folded, flat, f"  {spaced}\n")}
    assert len(normalized) == 1
    assert next(iter(normalized)).startswith("-----BEGIN CERTIFICATE-----\n")
    assert all(client._ssl.cert_store_stats().get("x509", 0) == 1 for client in clients)


@pytest.mark.asyncio
async def test_token_newline_is_stripped_before_the_header() -> None:
    seen: dict = {}

    def handler(method: str, url: str, body: Any):
        return 200, describe_payload()

    class _HeaderSession(_Session):
        def request(self, method: str, url: str, **kwargs: Any) -> _Response:
            seen["authorization"] = kwargs.get("headers", {}).get("authorization")
            return super().request(method, url, json=kwargs.get("json"))

    client = BridgeClient(
        "192.168.88.207",
        TOKEN + "\n",
        session=_HeaderSession(handler),
        ca_pem=CA_PEM,
    )
    import asyncio

    await client.describe()
    assert seen["authorization"] == f"Bearer {TOKEN}"
    assert "\n" not in seen["authorization"]


def test_host_outside_lan_is_refused_before_request() -> None:
    for host in ("10.0.0.5", "192.168.88.0", "192.168.88.255", "station.home", "127.0.0.1"):
        with pytest.raises(BridgeConnectionError, match="домашней"):
            BridgeClient(host, TOKEN, session=_Session(lambda *args: (200, {})), ca_pem=CA_PEM)


def test_ssl_context_trusts_only_the_pinned_pem() -> None:
    client = _client(lambda *args: (200, describe_payload()))
    assert client._ssl.check_hostname is True
    assert client._ssl.verify_mode == __import__("ssl").CERT_REQUIRED
    stats = client._ssl.cert_store_stats()
    assert stats.get("x509", 0) == 1
    assert stats.get("x509_ca", 0) == 0


@pytest.mark.asyncio
async def test_unsafe_error_text_is_replaced() -> None:
    payload = {"error": {"message": "failed sk-station-secret at /tmp/x"}}
    client = _client(lambda *args: (500, payload))
    with pytest.raises(BridgeApiError, match="ответил 500") as caught:
        await client.catalog()
    assert "sk-" not in str(caught.value)
    assert TOKEN not in str(caught.value)


def test_station_fixture_has_no_secrets() -> None:
    raw = json.dumps(stations_payload(), ensure_ascii=False)
    assert "sk-" not in raw
    assert "key_hash" not in raw
