"""Кнопки станции. Перезагрузка и рестарт моста не зависят от общей записи."""

from __future__ import annotations

from homeassistant.components.button import ButtonEntity
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from . import StationLlmConfigEntry
from .const import CONF_STATION_ID, CONF_WRITES, SUBENTRY_STATION
from .entity import StationEntity


async def async_setup_entry(
    hass: HomeAssistant, entry: StationLlmConfigEntry, async_add_entities: AddEntitiesCallback
) -> None:
    coordinator = entry.runtime_data
    writes = entry.data.get(CONF_WRITES) is True
    for subentry in entry.subentries.values():
        if subentry.subentry_type != SUBENTRY_STATION:
            continue
        station_id = int(subentry.data[CONF_STATION_ID])
        entities: list[ButtonEntity] = [
            RebootButton(coordinator, entry.unique_id, station_id),
            RestartBridgeButton(coordinator, entry.unique_id, station_id),
        ]
        if writes:
            row = coordinator.station(station_id) or {}
            if (row.get("capabilities") or {}).get("speech_test") is True:
                entities.append(SpeechButton(coordinator, entry.unique_id, station_id))
        async_add_entities(entities, config_subentry_id=subentry.subentry_id)


class RebootButton(StationEntity, ButtonEntity):
    _attr_name = "Перезагрузить колонку"
    _attr_icon = "mdi:restart"

    def __init__(self, coordinator, bridge_id: str, station_id: int) -> None:
        super().__init__(coordinator, bridge_id, station_id, "reboot")

    async def async_press(self) -> None:
        await self.coordinator.client.reboot(self._station_id)


class RestartBridgeButton(StationEntity, ButtonEntity):
    _attr_name = "Перезапустить мост"
    _attr_icon = "mdi:reload"

    def __init__(self, coordinator, bridge_id: str, station_id: int) -> None:
        super().__init__(coordinator, bridge_id, station_id, "restart_bridge")

    async def async_press(self) -> None:
        await self.coordinator.client.restart_bridge(self._station_id)


class SpeechButton(StationEntity, ButtonEntity):
    _attr_name = "Тест озвучки"

    def __init__(self, coordinator, bridge_id: str, station_id: int) -> None:
        super().__init__(coordinator, bridge_id, station_id, "speech_test")

    @property
    def available(self) -> bool:
        row = self.station or {}
        return super().available and (row.get("capabilities") or {}).get("speech_test") is True

    async def async_press(self) -> None:
        await self.coordinator.client.speech_test(self._station_id)
