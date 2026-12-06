"""Добавление моста и станций. Повтор того же адреса не создаёт вторую запись."""

from __future__ import annotations

import logging
from typing import Any

import voluptuous as vol

from homeassistant.config_entries import (
    ConfigEntry,
    ConfigFlow,
    ConfigFlowResult,
    ConfigSubentryFlow,
    SubentryFlowResult,
)
from homeassistant.const import CONF_HOST
from homeassistant.core import callback
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from homeassistant.helpers.selector import TextSelector, TextSelectorConfig

from .bridge import (
    BridgeApiError,
    BridgeAuthError,
    BridgeClient,
    BridgeConnectionError,
    BridgeError,
)
from .const import (
    CONF_CA_PEM,
    CONF_DEVICE,
    CONF_HOST,
    CONF_STATION_ID,
    CONF_TOKEN,
    CONF_WRITES,
    DEFAULT_PORT,
    DOMAIN,
    SUBENTRY_STATION,
)
from .model import display_name
from .net import bridge_target, pinned_ca

_LOGGER = logging.getLogger(__name__)

_USER_SCHEMA = vol.Schema(
    {
        vol.Required(CONF_HOST): str,
        vol.Required(CONF_TOKEN): str,
        vol.Required(CONF_CA_PEM): TextSelector(TextSelectorConfig(multiline=True)),
    }
)


def _client(hass, data: dict) -> BridgeClient:
    return BridgeClient(
        data[CONF_HOST],
        data[CONF_TOKEN],
        port=DEFAULT_PORT,
        session=async_get_clientsession(hass),
        ca_pem=data.get(CONF_CA_PEM) or None,
    )


class StationLlmConfigFlow(ConfigFlow, domain=DOMAIN):
    """Одна запись — один адаптер."""

    VERSION = 1

    @classmethod
    @callback
    def async_get_supported_subentry_types(
        cls, config_entry: ConfigEntry
    ) -> dict[str, type[ConfigSubentryFlow]]:
        # Кнопка «Добавить станцию» есть, только пока тип объявлен.
        # Запись выключена — типа нет, кнопка не рисуется и поток не стартует.
        if config_entry.data.get(CONF_WRITES) is not True:
            return {}
        return {SUBENTRY_STATION: StationSubentryFlow}

    async def async_step_user(self, user_input: dict[str, Any] | None = None) -> ConfigFlowResult:
        errors: dict[str, str] = {}
        if user_input is not None:
            host = bridge_target(user_input[CONF_HOST], DEFAULT_PORT)
            pem = pinned_ca(user_input.get(CONF_CA_PEM, ""))
            if host is None or pem is None:
                errors["base"] = "cannot_connect"
            else:
                cleaned = {
                    CONF_HOST: host,
                    CONF_TOKEN: user_input[CONF_TOKEN].strip(),
                    CONF_CA_PEM: pem,
                    CONF_WRITES: False,
                }
            if errors:
                return self.async_show_form(step_id="user", data_schema=_USER_SCHEMA, errors=errors)
            try:
                described = await _client(self.hass, cleaned).describe()
            except BridgeAuthError:
                errors["base"] = "invalid_auth"
            except BridgeConnectionError:
                errors["base"] = "cannot_connect"
            except BridgeApiError:
                errors["base"] = "unknown"
            else:
                bridge_id = str(described.get("bridge_id") or "")
                if not bridge_id:
                    errors["base"] = "unknown"
                else:
                    cleaned[CONF_WRITES] = described.get("writes_enabled") is True
                    await self.async_set_unique_id(bridge_id)
                    self._abort_if_unique_id_configured()
                    subentries = await _import_stations(self.hass, cleaned, bridge_id)
                    return self.async_create_entry(
                        title="Станции",
                        data=cleaned,
                        subentries=subentries,
                    )
        return self.async_show_form(step_id="user", data_schema=_USER_SCHEMA, errors=errors)


class StationSubentryFlow(ConfigSubentryFlow):
    """Добавить станцию внутри записи моста."""

    async def async_step_user(self, user_input: dict[str, Any] | None = None) -> SubentryFlowResult:
        errors: dict[str, str] = {}
        if user_input is not None:
            name = str(user_input["name"]).strip()
            address = str(user_input["address"]).strip()
            entry = self._get_entry()
            try:
                result = await _client(self.hass, entry.data).register(name, address)
            except BridgeAuthError:
                errors["base"] = "invalid_auth"
            except BridgeConnectionError:
                errors["base"] = "cannot_connect"
            except BridgeApiError:
                _LOGGER.debug("регистрация отклонена")
                errors["base"] = "rejected"
            else:
                station = result["station"]
                device = str(station.get("device") or "")
                station_id = station.get("id")
                if not isinstance(station_id, int) or _station_taken(entry, station_id, device):
                    return self.async_abort(reason="already_configured")
                return self.async_create_entry(
                    title=display_name(station) if station.get("name") else name,
                    data={CONF_STATION_ID: int(station["id"]), CONF_DEVICE: device},
                    unique_id=f"{entry.unique_id}:{station['id']}",
                )
        return self.async_show_form(
            step_id="user",
            data_schema=vol.Schema({vol.Required("name"): str, vol.Required("address"): str}),
            errors=errors,
        )


async def _import_stations(hass, data: dict, bridge_id: str) -> list[dict]:
    try:
        payload = await _client(hass, data).stations()
    except BridgeError:
        return []
    if payload.get("available") is not True:
        return []
    subentries = []
    seen_devices: set[str] = set()
    seen_ids: set[int] = set()
    for row in payload.get("stations") or []:
        if not isinstance(row, dict) or not isinstance(row.get("id"), int):
            continue
        device = str(row.get("device") or "")
        if row["id"] in seen_ids or device in seen_devices:
            continue
        seen_ids.add(row["id"])
        seen_devices.add(device)
        subentries.append(
            {
                "subentry_type": SUBENTRY_STATION,
                "title": display_name(row),
                "unique_id": f"{bridge_id}:{row['id']}",
                "data": {CONF_STATION_ID: row["id"], CONF_DEVICE: device},
            }
        )
    return subentries


def _station_taken(entry: ConfigEntry, station_id: int, device: str) -> bool:
    for subentry in entry.subentries.values():
        if subentry.data.get(CONF_STATION_ID) == station_id:
            return True
        if device and subentry.data.get(CONF_DEVICE) == device:
            return True
    return False
