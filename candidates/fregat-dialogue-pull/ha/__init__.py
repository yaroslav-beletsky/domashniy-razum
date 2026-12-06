"""Интеграция станций: один координатор на адаптер, устройство на пару мост/станция."""

from __future__ import annotations

import logging

from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HassJob, HomeAssistant
from homeassistant.exceptions import ConfigEntryAuthFailed, ConfigEntryNotReady
from homeassistant.helpers.aiohttp_client import async_get_clientsession

from .bridge import BridgeAuthError, BridgeClient, BridgeError
from .const import CONF_CA_PEM, CONF_HOST, CONF_STATION_ID, CONF_TOKEN, DEFAULT_PORT, DOMAIN, PLATFORMS, SUBENTRY_STATION
from .coordinator import StationLlmCoordinator
from .dialogue_http import CoreDialogue, DialogueReadView, DialogueScriptView
from .dialogue_pull import load_settings, tls_probe
from .model import display_name

_LOGGER = logging.getLogger(__name__)

type StationLlmConfigEntry = ConfigEntry[StationLlmCoordinator]


async def async_setup_entry(hass: HomeAssistant, entry: StationLlmConfigEntry) -> bool:
    data = entry.data
    client = BridgeClient(
        data[CONF_HOST],
        data[CONF_TOKEN],
        port=DEFAULT_PORT,
        session=async_get_clientsession(hass),
        ca_pem=data.get(CONF_CA_PEM) or None,
    )
    try:
        description = await client.describe()
    except BridgeAuthError as err:
        raise ConfigEntryAuthFailed("неверный токен адаптера") from err
    except BridgeError as err:
        raise ConfigEntryNotReady("описание адаптера недоступно") from err
    raw_scopes = description.get("scopes")
    scopes = frozenset(scope for scope in raw_scopes if isinstance(scope, str)) if isinstance(raw_scopes, list) else frozenset()
    station_ids = tuple(dict.fromkeys(
        subentry.data[CONF_STATION_ID] for subentry in entry.subentries.values()
        if subentry.subentry_type == SUBENTRY_STATION and type(subentry.data.get(CONF_STATION_ID)) is int
    ))
    coordinator = StationLlmCoordinator(hass, client, entry.unique_id or "", station_ids, scopes)
    await coordinator.async_config_entry_first_refresh()
    if coordinator.events is not None and station_ids:
        await coordinator.events.async_refresh()
    entry.runtime_data = coordinator
    _align_subentry_titles(hass, entry, coordinator)
    await hass.config_entries.async_forward_entry_setups(entry, PLATFORMS)
    if (core := hass.data[DOMAIN].get("dialogue_pull")) is not None:
        core.attach(entry.entry_id)
    return True


async def async_unload_entry(hass: HomeAssistant, entry: StationLlmConfigEntry) -> bool:
    core = hass.data[DOMAIN].get("dialogue_pull")
    if core is not None:
        await core.detach(entry.entry_id)
    unloaded = await hass.config_entries.async_unload_platforms(entry, PLATFORMS)
    if not unloaded and core is not None:
        core.attach(entry.entry_id)
    return unloaded


def _align_subentry_titles(hass: HomeAssistant, entry: StationLlmConfigEntry, coordinator: StationLlmCoordinator) -> None:
    """Подзапись получает то же имя, что и устройство. Чужое имя («Кухня2018») заменяется."""
    for subentry in entry.subentries.values():
        if subentry.subentry_type != SUBENTRY_STATION:
            continue
        station_id = subentry.data.get(CONF_STATION_ID)
        if not isinstance(station_id, int):
            continue
        row = coordinator.station(station_id)
        if not row:
            continue
        title = display_name({**row, "id": station_id})
        if subentry.title == title:
            continue
        hass.config_entries.async_update_subentry(entry, subentry, title=title)


async def async_setup(hass: HomeAssistant, config: dict) -> bool:
    hass.data.setdefault(DOMAIN, {})
    try:
        settings = await hass.async_add_executor_job(load_settings, hass.config.path("station-llm-dialogue"))
    except (OSError, ValueError):
        _LOGGER.warning("Dialogue disabled: invalid provisioning")
        return True
    if settings is None:
        return True
    mode, context, key = settings
    if mode == "tls-only":
        # One bounded handshake in Core, no view, no HTTP client, no signing key.
        result = await tls_probe(context)
        _LOGGER.warning("Dialogue TLS-only: %s", result)
        return True
    core = CoreDialogue(hass, context, key)
    hass.data[DOMAIN]["dialogue_pull"] = core
    hass.async_add_shutdown_job(HassJob(core.shutdown))
    for view in (DialogueReadView, DialogueScriptView):
        hass.http.register_view(view(core))
    return True
