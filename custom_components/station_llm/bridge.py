"""Клиент адаптера. Ходит только на разрешённый адрес, сертификат — только закреплённый PEM."""

from __future__ import annotations

import re
import ssl
from typing import Any

import aiohttp

from .const import DEFAULT_PORT
from .model import VOICE_CONTROL_REASON, VOICE_CONTROL_UNSUPPORTED
from .net import bridge_target, pinned_ca

_SAFE_MESSAGE = re.compile(r"^[\w .,:—-]{0,180}$", re.UNICODE)
VOICE_ID = re.compile(r"[a-z]{1,24}(?:@[a-z]{1,24})?", re.ASCII)


class BridgeError(Exception):
    """Базовая ошибка моста. В текст не попадает токен и сырой ответ."""


class BridgeAuthError(BridgeError):
    """Адаптер отклонил токен."""


class BridgeConnectionError(BridgeError):
    """Адаптер не ответил или сертификат не сошёлся."""


class BridgeApiError(BridgeError):
    """Адаптер ответил ошибкой протокола."""

    def __init__(self, message: str, status: int = 0, *, version_conflict: bool = False, code: str | None = None) -> None:
        super().__init__(message)
        self.status = status
        self.version_conflict = version_conflict
        self.code = code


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
        self, method: str, path: str, body: dict | None = None, *, allow_unsupported: bool = True,
        timeout: int = 8, allow_redirects: bool = True,
    ) -> Any:
        try:
            async with self._session.request(
                method,
                f"{self._base}{path}",
                json=body,
                headers={"authorization": f"Bearer {self._token}", "accept": "application/json"},
                ssl=self._ssl,
                timeout=aiohttp.ClientTimeout(total=timeout),
                allow_redirects=allow_redirects,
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
                    code = error.get("type") if isinstance(error, dict) and isinstance(error.get("type"), str) else None
                    raise BridgeApiError(_error_message(payload, response.status), response.status, version_conflict=conflict, code=code)
                return payload
        except BridgeError:
            raise
        except TimeoutError as err:
            raise BridgeConnectionError("адаптер не ответил вовремя") from err
        except (aiohttp.ClientError, ssl.SSLError) as err:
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

    async def voice(self, station_id: int, option: str | None = None) -> dict:
        if type(station_id) is not int or not 1 <= station_id <= 2_147_483_647:
            raise BridgeApiError("неверный id станции")
        if option is not None and (not isinstance(option, str) or not VOICE_ID.fullmatch(option)):
            raise BridgeApiError("неверный голос")
        data = await self._request(
            "GET" if option is None else "POST", f"/v1/stations/{station_id}/voice",
            None if option is None else {"voice": option}, allow_unsupported=False,
            timeout=20 if option is None else 55, allow_redirects=False,
        )
        if isinstance(data, dict) and data.get("voice_control") == VOICE_CONTROL_UNSUPPORTED:
            # Панель заявила возможность колонки. Это известный факт, а не сбой связи:
            # варианта и фактического голоса в документе нет, записи быть не может.
            reason = data.get("reason")
            if option is not None or type(data.get("station")) is not int or data["station"] != station_id:
                raise BridgeApiError("адаптер не подтвердил голос станции")
            return {
                "station": station_id,
                "voice_control": VOICE_CONTROL_UNSUPPORTED,
                "reason": reason if isinstance(reason, str) and VOICE_CONTROL_REASON.fullmatch(reason) else None,
            }
        if (not isinstance(data, dict) or type(data.get("station")) is not int or data["station"] != station_id
            or "option" not in data or (data["option"] is not None and not _voice_id(data["option"]))
            or not _voice_id(data.get("voice")) or (option is not None and data["option"] != option)):
            raise BridgeApiError("адаптер не подтвердил голос станции")
        return data

    async def voice_budget(self, station_id: int, override_s: int | None = None, *, write: bool = False) -> dict:
        if type(station_id) is not int or not 1 <= station_id <= 2_147_483_647:
            raise BridgeApiError("неверный id станции")
        if write and override_s is not None and (type(override_s) is not int or not 8 <= override_s <= 24):
            raise BridgeApiError("неверное время ожидания")
        data = await self._request(
            "PATCH" if write else "GET", f"/v1/stations/{station_id}/voice-budget",
            {"override_s": override_s} if write else None, allow_unsupported=False, allow_redirects=False,
        )
        if not _voice_budget(data, station_id) or (write and data["override_s"] != override_s):
            raise BridgeApiError("адаптер не подтвердил время ожидания")
        return data

    async def events(self, station_id: int, after: int) -> dict:
        return await self._station_document("GET", f"/v1/stations/{station_id}/events?after={after}")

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


def _voice_budget(data: Any, station_id: int) -> bool:
    if not isinstance(data, dict) or data.get("station_id") != station_id or data.get("step_s") != 1:
        return False
    low, high = data.get("min_s"), data.get("max_s")
    if type(low) is not int or type(high) is not int or not 1 <= low <= high <= 120:
        return False

    def seconds(value: Any) -> bool:
        return type(value) is int and low <= value <= high

    return seconds(data.get("default_s")) and seconds(data.get("effective_s")) and (
        data.get("override_s") is None or seconds(data.get("override_s"))
    )


def _voice_id(value: Any) -> bool:
    return isinstance(value, str) and VOICE_ID.fullmatch(value) is not None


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
