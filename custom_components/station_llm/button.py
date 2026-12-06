"""Кнопки станции. Перезагрузка и рестарт моста не зависят от общей записи."""

from __future__ import annotations

from homeassistant.components.button import ButtonEntity
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from . import StationLlmConfigEntry
from .bridge import BridgeError
from .const import CONF_STATION_ID, CONF_WRITES, SUBENTRY_STATION
from .entity import StationEntity
from .model import voice_budget_ready, voice_select_enabled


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
        if voice_select_enabled(station_id, coordinator.scopes, coordinator.voice_station_ids):
            entities.append(VoiceBudgetResetButton(coordinator, entry.unique_id, station_id))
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


class VoiceBudgetResetButton(StationEntity, ButtonEntity):
    _attr_name = "Сбросить время ожидания"
    _attr_icon = "mdi:timer-off-outline"

    def __init__(self, coordinator, bridge_id: str, station_id: int) -> None:
        super().__init__(coordinator, bridge_id, station_id, "voice_budget_reset")

    @property
    def available(self) -> bool:
        # Пустой словарь — тоже dict: без пределов от адаптера кнопка недоступна, как и число.
        budget = (self.coordinator.data or {}).get("voice_budget", {}).get(self._station_id)
        return super().available and voice_budget_ready(budget)

    async def async_press(self) -> None:
        if not self.available:
            raise HomeAssistantError("Время ожидания недоступно")
        try:
            await self.coordinator.client.voice_budget(self._station_id, None, write=True)
        except BridgeError:
            raise HomeAssistantError("Лимит ожидания недоступен") from None
        await self.coordinator.async_refresh()
