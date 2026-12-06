"""Общая база сущностей. unique_id — пара мост и станция, не адрес и не комната."""

from __future__ import annotations

from typing import Any

from homeassistant.helpers.device_registry import DeviceInfo
from homeassistant.helpers.update_coordinator import CoordinatorEntity

from .const import ATTR_BRIDGE_ID, ATTR_STATION_ID, DOMAIN
from .coordinator import StationLlmCoordinator
from .model import display_name


class StationEntity(CoordinatorEntity[StationLlmCoordinator]):
    _attr_has_entity_name = True

    def __init__(
        self,
        coordinator: StationLlmCoordinator,
        bridge_id: str,
        station_id: int,
        key: str,
    ) -> None:
        super().__init__(coordinator)
        self._bridge_id = bridge_id
        self._station_id = station_id
        self._key = key
        self._attr_unique_id = f"{bridge_id}:{station_id}:{key}"
        self._attr_icon = "mdi:speaker"

    @property
    def station(self) -> dict[str, Any] | None:
        return self.coordinator.station(self._station_id)

    @property
    def available(self) -> bool:
        return self.coordinator.last_update_success and self.station is not None

    @property
    def device_info(self) -> DeviceInfo:
        row = self.station or {}
        # default_name, не name. В HA Core 2026.11.3 name при каждом опросе
        # перезаписывает имя устройства, включая переименование в карточке.
        # default_name пишется только пока имя пустое и уйдёт в 2027.9.
        suggested = display_name({**row, "id": self._station_id})
        return DeviceInfo(
            identifiers={(DOMAIN, f"{self._bridge_id}:{self._station_id}")},
            default_name=suggested,
            manufacturer="Яндекс",
            model=row.get("device"),
            suggested_area=row.get("room") or None,
        )

    @property
    def extra_state_attributes(self) -> dict[str, Any]:
        return {ATTR_BRIDGE_ID: self._bridge_id, ATTR_STATION_ID: self._station_id}
