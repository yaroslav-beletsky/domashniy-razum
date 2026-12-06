"""Клиент адаптера. Ходит только на разрешённый адрес, сертификат — только закреплённый PEM."""

from __future__ import annotations

import json
import re
import ssl
from typing import Any

import aiohttp

from .const import DEFAULT_PORT
from .net import bridge_target, pinned_ca

_SAFE_MESSAGE = re.compile(r"^[\w .,:—-]{0,180}$", re.UNICODE)


class BridgeError(Exception):
    """Базовая ошибка моста. В текст не попадает токен и сырой ответ."""


class BridgeAuthError(BridgeError):
    """Адаптер отклонил токен."""


class BridgeConnectionError(BridgeError):
    """Адаптер не ответил или сертификат не сошёлся."""


class BridgeApiError(BridgeError):
    """Адаптер ответил ошибкой протокола."""

    def __init__(self, message: str, status: int = 0, *, version_conflict: bool = False) -> None:
        super().__init__(message)
        self.status = status
        self.version_conflict = version_conflict


class BridgeClient:
    """Тонкий клиент фиксированного API /v1. Не универсальный прокси."""

    def __init__(
        self,
        host: str,
        token: str,
        *,
        port: int = DEFAULT_PORT,
        session: aiohttp.ClientSession,
        ca_pem: str | None = None,
        allow_hosts: tuple[str, ...] = (),
    ) -> None:
        target = bridge_target(host, port, allow_hosts=allow_hosts)
        if target is None:
            raise BridgeConnectionError("адрес адаптера не из домашней сети")
        pem = pinned_ca(ca_pem or "")
        if pem is None:
            raise BridgeConnectionError("нет закреплённого сертификата")
        self._base = f"https://{target}:{DEFAULT_PORT}"
        self._token = str(token or "").strip()
        self._session = session
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        context.minimum_version = ssl.TLSVersion.TLSv1_2
        context.check_hostname = True
        context.verify_mode = ssl.CERT_REQUIRED
        try:
            context.load_verify_locations(cadata=pem)
        except ssl.SSLError as err:
            raise BridgeConnectionError("закреплённый сертификат не читается") from err
        self._ssl = context

    async def _request(
        self, method: str, path: str, body: dict | None = None, *, allow_unsupported: bool = True
    ) -> Any:
        try:
            async with self._session.request(
                method,
                f"{self._base}{path}",
                json=body,
                headers={"authorization": f"Bearer {self._token}", "accept": "application/json"},
                ssl=self._ssl,
                timeout=aiohttp.ClientTimeout(total=8),
            ) as response:
                payload = await _read_json(response)
                if response.status == 401:
                    raise BridgeAuthError("неверный токен адаптера")
                if response.status == 403:
                    raise BridgeApiError("запись выключена", response.status)
                if allow_unsupported and response.status == 501 and isinstance(payload, dict):
                    return payload
                if response.status >= 400:
                    error = payload.get("error") if isinstance(payload, dict) else None
                    conflict = response.status == 409 and isinstance(error, dict) and error.get("type") == "version_conflict"
                    raise BridgeApiError(_error_message(payload, response.status), response.status, version_conflict=conflict)
                return payload
        except BridgeError:
            raise
        except (aiohttp.ClientError, TimeoutError, ssl.SSLError) as err:
            raise BridgeConnectionError("адаптер недоступен") from err

    async def describe(self) -> dict:
        data = await self._request("GET", "/v1")
        if not isinstance(data, dict) or "bridge_id" not in data:
            raise BridgeApiError("адаптер не описал себя")
        return data

    async def stations(self) -> dict:
        data = await self._request("GET", "/v1/stations")
        if not isinstance(data, dict):
            raise BridgeApiError("адаптер вернул не список")
        return data

    async def catalog(self) -> dict:
        data = await self._request("GET", "/v1/catalog")
        return data if isinstance(data, dict) else {}

    async def register(self, name: str, address: str) -> dict:
        data = await self._request("POST", "/v1/stations", {"name": name, "address": address})
        if not isinstance(data, dict) or "station" not in data:
            raise BridgeApiError("адаптер не вернул станцию")
        return data

    async def settings(self, station_id: int) -> dict:
        return await self._station_document("GET", f"/v1/stations/{station_id}/settings")

    async def events(self, station_id: int, after: int) -> dict:
        return await self._station_document("GET", f"/v1/stations/{station_id}/events?after={after}")

    async def dialogue(self, station_id: int, dialogue_token: str) -> dict:
        if type(station_id) is not int or not 1 <= station_id <= 2_147_483_647:
            raise BridgeApiError("неверный id станции")
        if not valid_dialogue_token(dialogue_token) or dialogue_token == self._token:
            raise BridgeApiError("голосовой аудит недоступен", 403)
        try:
            async with self._session.request(
                "GET", f"{self._base}/v1/stations/{station_id}/dialogue",
                headers={"authorization": f"Bearer {dialogue_token}", "accept": "application/json"},
                ssl=self._ssl,
                timeout=aiohttp.ClientTimeout(total=6),
                allow_redirects=False,
            ) as response:
                if response.status != 200 or response.content_type != "application/json":
                    raise BridgeApiError("голосовой аудит недоступен", response.status)
                raw = bytearray()
                async for chunk in response.content.iter_chunked(4096):
                    raw.extend(chunk)
                    if len(raw) > 48_000:
                        raise BridgeApiError("неверный ответ адаптера")
                try:
                    return _dialogue_payload(json.loads(raw), station_id, (dialogue_token, self._token))
                except (ValueError, RecursionError):
                    # The parser exception can carry the full response; do not chain it.
                    pass
                raise BridgeApiError("неверный ответ адаптера")
        except (aiohttp.ClientError, TimeoutError, ssl.SSLError):
            pass
        raise BridgeConnectionError("адаптер недоступен")

    async def _station_document(self, method: str, path: str) -> dict:
        data = await self._request(method, path, allow_unsupported=False)
        if not isinstance(data, dict):
            raise BridgeApiError("неверный ответ адаптера")
        return data

    async def set_alfred_mode(self, station_id: int, mode: str, base_version: int) -> None:
        await self._request(
            "POST", f"/v1/stations/{station_id}/alfred-mode",
            {"alfred_mode": mode, "base_version": base_version}, allow_unsupported=False,
        )

    async def set_brain(self, station_id: int, brain: str, base_version: int) -> None:
        await self._request(
            "POST", f"/v1/stations/{station_id}/brain",
            {"brain": brain, "base_version": base_version}, allow_unsupported=False,
        )

    async def bind_agent(self, station_id: int, agent_id: int | None) -> None:
        await self._request("POST", f"/v1/stations/{station_id}/agent", {"agent_id": agent_id})

    async def set_volume(self, station_id: int, level: int) -> dict:
        data = await self._request("POST", f"/v1/stations/{station_id}/volume", {"level": level})
        return data if isinstance(data, dict) else {}

    async def reboot(self, station_id: int) -> dict:
        data = await self._request("POST", f"/v1/stations/{station_id}/reboot", {})
        return data if isinstance(data, dict) else {}

    async def restart_bridge(self, station_id: int) -> dict:
        data = await self._request("POST", f"/v1/stations/{station_id}/restart-bridge", {})
        return data if isinstance(data, dict) else {}

    async def speech_test(self, station_id: int) -> dict:
        data = await self._request("POST", f"/v1/stations/{station_id}/speech-test", {})
        return data if isinstance(data, dict) else {}


async def _read_json(response: aiohttp.ClientResponse) -> Any:
    try:
        return await response.json(content_type=None)
    except (aiohttp.ContentTypeError, ValueError):
        return None


def valid_dialogue_token(token: Any) -> bool:
    return isinstance(token, str) and re.fullmatch(r"[0-9a-f]{64}", token) is not None


def _dialogue_payload(data: Any, station_id: int, secrets: tuple[str, ...]) -> dict:
    if (not isinstance(data, dict) or type(data.get("station_id")) is not int
        or data["station_id"] != station_id or data.get("source") != "voice_audit"
        or "openclaw_final" not in data or data["openclaw_final"] is not None):
        raise ValueError
    result = {"station_id": station_id, "source": "voice_audit", "openclaw_final": None}
    for field, max_chars in (("heard", 300), ("speech", 1000)):
        rows = data.get(field)
        if not isinstance(rows, list) or len(rows) > 5:
            raise ValueError
        result[field] = []
        for row in rows:
            if not isinstance(row, dict):
                raise ValueError
            stamp, text = row.get("ts_ms"), row.get("text")
            if (type(stamp) is not int or not 0 < stamp <= 8_640_000_000_000_000
                or not isinstance(text, str) or not 1 <= len(text) <= max_chars
                or any(0xD800 <= ord(char) <= 0xDFFF for char in text)):
                raise ValueError
            if any(secret and secret in text for secret in secrets):
                raise ValueError
            result[field].append({"ts_ms": stamp, "text": text})
    return result


def _error_message(payload: Any, status: int) -> str:
    if isinstance(payload, dict):
        error = payload.get("error")
        message = ""
        if isinstance(error, dict) and isinstance(error.get("message"), str):
            message = error["message"]
        elif isinstance(error, str):
            message = error
        if message and _SAFE_MESSAGE.fullmatch(message) and "sk-" not in message.lower():
            return message[:180]
    return f"адаптер ответил {status}"
