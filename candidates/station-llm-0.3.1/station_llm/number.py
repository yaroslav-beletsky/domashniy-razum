"""Громкость и время ожидания ответа. Громкость — только если мост объявил поддержку."""

from __future__ import annotations

from homeassistant.components.number import NumberEntity
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from . import StationLlmConfigEntry
from .bridge import BridgeError
from .const import CONF_STATION_ID, CONF_WRITES, SUBENTRY_STATION
from .entity import StationEntity
from .model import VOICE_BUDGET_MAX_S, VOICE_BUDGET_MIN_S, voice_budget_ready, voice_select_enabled


async def async_setup_entry(
    hass: HomeAssistant, entry: StationLlmConfigEntry, async_add_entities: AddEntitiesCallback
) -> None:
    coordinator = entry.runtime_data
    writes = entry.data.get(CONF_WRITES) is True
    for subentry in entry.subentries.values():
        if subentry.subentry_type != SUBENTRY_STATION:
            continue
        station_id = int(subentry.data[CONF_STATION_ID])
        entities: list[NumberEntity] = []
        if writes and ((coordinator.station(station_id) or {}).get("capabilities") or {}).get("volume") is True:
            entities.append(VolumeNumber(coordinator, entry.unique_id, station_id))
        if voice_select_enabled(station_id, coordinator.scopes, coordinator.voice_station_ids):
            entities.append(VoiceBudgetNumber(coordinator, entry.unique_id, station_id))
        if entities:
            async_add_entities(entities, config_subentry_id=subentry.subentry_id)


class VolumeNumber(StationEntity, NumberEntity):
    _attr_name = "Громкость"
    _attr_native_min_value = 0
    _attr_native_max_value = 100
    _attr_native_step = 10

    def __init__(self, coordinator, bridge_id: str, station_id: int) -> None:
        super().__init__(coordinator, bridge_id, station_id, "volume")

    @property
    def available(self) -> bool:
        row = self.station or {}
        return super().available and (row.get("capabilities") or {}).get("volume") is True

    @property
    def native_value(self) -> float | None:
        return None

    async def async_set_native_value(self, value: float) -> None:
        await self.coordinator.client.set_volume(self._station_id, int(value))


class VoiceBudgetNumber(StationEntity, NumberEntity):
    _attr_name = "Время ожидания ответа"
    _attr_native_unit_of_measurement = "s"
    _attr_native_step = 1

    def __init__(self, coordinator, bridge_id: str, station_id: int) -> None:
        super().__init__(coordinator, bridge_id, station_id, "voice_budget")

    @property
    def _budget(self) -> dict:
        return (self.coordinator.data or {}).get("voice_budget", {}).get(self._station_id, {})

    @property
    def available(self) -> bool:
        return super().available and voice_budget_ready(self._budget)

    def _bound(self, key: str, default: int) -> float:
        value = self._budget.get(key)
        return value if type(value) is int else default

    # Core 2026.11 читает границы в capability_attributes раньше available и при каждой
    # записи состояния. Без пределов от адаптера отдаём контракт моста, иначе KeyError
    # при добавлении сущности — и её вообще не будет в реестре.
    @property
    def native_min_value(self) -> float:
        return self._bound("min_s", VOICE_BUDGET_MIN_S)

    @property
    def native_max_value(self) -> float:
        return self._bound("max_s", VOICE_BUDGET_MAX_S)

    @property
    def native_value(self) -> float | None:
        value = self._budget.get("effective_s")
        return float(value) if isinstance(value, int) else None

    @property
    def extra_state_attributes(self) -> dict:
        budget = self._budget
        return {**super().extra_state_attributes, "override_s": budget.get("override_s"), "default_s": budget.get("default_s")}

    async def async_set_native_value(self, value: float) -> None:
        seconds = int(value)
        if not self.available or seconds != value or not self.native_min_value <= seconds <= self.native_max_value:
            raise HomeAssistantError("Время ожидания недоступно")
        try:
            await self.coordinator.client.voice_budget(self._station_id, seconds, write=True)
        except BridgeError:
            raise HomeAssistantError("Лимит ожидания недоступен") from None
        await self.coordinator.async_refresh()
