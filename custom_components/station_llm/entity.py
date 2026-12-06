"""Общая база сущностей. unique_id — пара мост и станция, не адрес и не комната."""

from __future__ import annotations

from typing import Any

from homeassistant.helpers import entity_registry as er
from homeassistant.helpers.device_registry import DeviceInfo
from homeassistant.helpers.update_coordinator import CoordinatorEntity

from .const import ATTR_BRIDGE_ID, ATTR_STATION_ID, CONF_STATION_ID, DOMAIN, SUBENTRY_STATION
from .coordinator import StationLlmCoordinator
from .model import display_name, entity_unique_id, voice_select_enabled, voice_view


def voice_subentries(entry, coordinator: StationLlmCoordinator) -> dict[int, str]:
    """Станции с выбором голоса: id станции — её подзапись. Права те же, что у выбора."""
    targets = {}
    for subentry in entry.subentries.values():
        if subentry.subentry_type == SUBENTRY_STATION:
            station_id = int(subentry.data[CONF_STATION_ID])
            if voice_select_enabled(station_id, coordinator.scopes, coordinator.voice_station_ids):
                targets[station_id] = subentry.subentry_id
    return targets


class VoiceViewEntities:
    """Ровно одна сущность голоса на станцию: «Голос станции» или «Смена голоса».

    Платформа показывает свой вид (view) и после каждого опроса сверяет его с голосовым
    документом станции. Панель заявила другую возможность — своя сущность снимается
    из реестра, вместо неё другую платформа добавляет свою. Документа нет (адаптер
    недоступен, голос не прочитался) — показанное не меняется: нет связи не подменяется
    «Не поддерживается».
    """

    def __init__(self, hass, entry, coordinator, *, domain, key, view, default, factory, async_add_entities) -> None:
        self._registry = er.async_get(hass)
        self._bridge_id = entry.unique_id or ""
        self._coordinator = coordinator
        self._domain = domain
        self._key = key
        self._view = view
        self._default = default  # при установке без документа показывают выбор, как раньше
        self._factory = factory
        self._add_entities = async_add_entities
        self._targets = voice_subentries(entry, coordinator)
        self._added: set[int] = set()
        self._first = True

    def apply(self) -> None:
        """При установке платформы и после каждого опроса адаптера."""
        voice = (self._coordinator.data or {}).get("voice") or {}
        first, self._first = self._first, False
        for station_id, subentry_id in self._targets.items():
            view = voice_view(voice.get(station_id))
            if view == self._view or (view is None and first and self._default):
                if station_id not in self._added:
                    self._add_entities([self._factory(station_id)], config_subentry_id=subentry_id)
                    self._added.add(station_id)
            elif view is not None:
                entity_id = self._registry.async_get_entity_id(
                    self._domain, DOMAIN, entity_unique_id(self._bridge_id, station_id, self._key)
                )
                if entity_id is not None:
                    self._registry.async_remove(entity_id)
                self._added.discard(station_id)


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
