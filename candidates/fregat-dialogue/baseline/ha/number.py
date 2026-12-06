"""Громкость. Сущность появляется только если мост объявил поддержку для станции."""

from __future__ import annotations

from homeassistant.components.number import NumberEntity
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from . import StationLlmConfigEntry
from .const import CONF_STATION_ID, CONF_WRITES, SUBENTRY_STATION
from .entity import StationEntity


async def async_setup_entry(
    hass: HomeAssistant, entry: StationLlmConfigEntry, async_add_entities: AddEntitiesCallback
) -> None:
    if entry.data.get(CONF_WRITES) is not True:
        async_add_entities([])
        return
    coordinator = entry.runtime_data
    for subentry in entry.subentries.values():
        if subentry.subentry_type != SUBENTRY_STATION:
            continue
        station_id = int(subentry.data[CONF_STATION_ID])
        row = coordinator.station(station_id) or {}
        if (row.get("capabilities") or {}).get("volume") is not True:
            continue
        async_add_entities(
            [VolumeNumber(coordinator, entry.unique_id, station_id)],
            config_subentry_id=subentry.subentry_id,
        )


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
