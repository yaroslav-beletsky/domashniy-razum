"""Связь, последняя активность, модель и голос. Последние два только на чтение."""

from __future__ import annotations

from homeassistant.components.sensor import SensorDeviceClass, SensorEntity
from homeassistant.const import EntityCategory
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from . import StationLlmConfigEntry
from .const import CONF_STATION_ID, LINK_OBSERVED, LINK_ONLINE, LINK_UNKNOWN, SUBENTRY_STATION
from .entity import StationEntity
from .model import journal_lines

_LINK_LABELS = {
    LINK_ONLINE: "на связи",
    LINK_OBSERVED: "замечена",
    LINK_UNKNOWN: "нет данных",
}


async def async_setup_entry(
    hass: HomeAssistant, entry: StationLlmConfigEntry, async_add_entities: AddEntitiesCallback
) -> None:
    coordinator = entry.runtime_data
    for subentry in entry.subentries.values():
        if subentry.subentry_type != SUBENTRY_STATION:
            continue
        station_id = int(subentry.data[CONF_STATION_ID])
        # HA 2026.11.3 вешает устройство на подзапись аргументом async_add_entities.
        # Атрибут сущности config_subentry_id ядро не читает. Один вызов — одна подзапись.
        entities = [
            LinkSensor(coordinator, entry.unique_id, station_id),
            ActivitySensor(coordinator, entry.unique_id, station_id),
            InheritedSensor(coordinator, entry.unique_id, station_id, "model", "Модель"),
            InheritedSensor(coordinator, entry.unique_id, station_id, "voice", "Голос"),
            JournalSensor(coordinator, entry.unique_id, station_id),
        ]
        if coordinator.events is not None:
            entities.append(EventsSensor(coordinator, entry.unique_id, station_id))
        async_add_entities(entities, config_subentry_id=subentry.subentry_id)


class LinkSensor(StationEntity, SensorEntity):
    _attr_name = "Связь"
    _attr_translation_key = "link"
    _attr_options = list(_LINK_LABELS)
    _attr_device_class = SensorDeviceClass.ENUM

    def __init__(self, coordinator, bridge_id: str, station_id: int) -> None:
        super().__init__(coordinator, bridge_id, station_id, "link")

    @property
    def native_value(self) -> str | None:
        row = self.station
        if not row:
            return None
        link = row.get("link")
        return link if link in _LINK_LABELS else LINK_UNKNOWN


class ActivitySensor(StationEntity, SensorEntity):
    _attr_name = "Последняя активность"
    _attr_device_class = SensorDeviceClass.TIMESTAMP
    _attr_entity_category = EntityCategory.DIAGNOSTIC

    def __init__(self, coordinator, bridge_id: str, station_id: int) -> None:
        super().__init__(coordinator, bridge_id, station_id, "last_activity")

    @property
    def native_value(self):
        row = self.station
        if not row:
            return None
        activity = row.get("last_activity") or {}
        return activity.get("at")

    @property
    def extra_state_attributes(self):
        base = super().extra_state_attributes
        activity = (self.station or {}).get("last_activity") or {}
        return {**base, "source": activity.get("source"), "event": activity.get("event")}


class InheritedSensor(StationEntity, SensorEntity):
    """Диагностические данные агента; выбор голоса станции читает панель отдельно."""

    _attr_entity_category = EntityCategory.DIAGNOSTIC

    def __init__(self, coordinator, bridge_id: str, station_id: int, field: str, name: str) -> None:
        super().__init__(coordinator, bridge_id, station_id, field)
        self._field = field
        self._attr_name = name

    @property
    def native_value(self) -> str | None:
        row = self.station
        if not row:
            return None
        value = (row.get(self._field) or {}).get("value")
        return value if isinstance(value, str) and value else "неизвестно"

    @property
    def extra_state_attributes(self):
        base = super().extra_state_attributes
        field = (self.station or {}).get(self._field) or {}
        return {**base, "source": field.get("source") or "unknown", "writable": False}


class JournalSensor(StationEntity, SensorEntity):
    """Короткий журнал аудита агента. Это не лог моста на колонке и не сырой текст."""

    _attr_name = "Журнал"
    _attr_icon = "mdi:text-box-outline"
    _attr_entity_category = EntityCategory.DIAGNOSTIC

    def __init__(self, coordinator, bridge_id: str, station_id: int) -> None:
        super().__init__(coordinator, bridge_id, station_id, "journal")

    @property
    def available(self) -> bool:
        return (
            super().available
            and self.coordinator.data.get("audit_known") is True
            and isinstance((self.station or {}).get("journal"), list)
        )

    @property
    def native_value(self) -> str | None:
        if not self.available:
            return None
        journal = self._lines()
        return journal[0]["event"] if journal else "пусто"

    @property
    def extra_state_attributes(self):
        base = super().extra_state_attributes
        journal = self._lines() if self.available else []
        return {**base, "lines": journal, "last_event_at": journal[0]["at"] if journal else None}

    def _lines(self) -> list[dict[str, str]]:
        return journal_lines((self.station or {}).get("journal"))


class EventsSensor(StationEntity, SensorEntity):
    _attr_name = "События"
    _attr_icon = "mdi:timeline-text-outline"
    _attr_entity_category = EntityCategory.DIAGNOSTIC

    def __init__(self, coordinator, bridge_id: str, station_id: int) -> None:
        super().__init__(coordinator.events, bridge_id, station_id, "events")
        self._settings_coordinator = coordinator

    @property
    def station(self) -> dict | None:
        return self._settings_coordinator.station(self._station_id)

    @property
    def available(self) -> bool:
        return self.coordinator.last_update_success and self._station_id in (self.coordinator.data or {})

    @property
    def native_value(self) -> str:
        events = self._snapshot().get("events", [])
        if not events:
            return "нет событий"
        last = events[-1]
        duration = last["duration_ms"]
        return f'{last["stage"]}: {last["state"]}' + (f" · {duration} мс" if duration is not None else "")

    @property
    def extra_state_attributes(self):
        snapshot = self._snapshot()
        return {**super().extra_state_attributes, "events": snapshot.get("events", []), "cursor": snapshot.get("cursor")}

    def _snapshot(self) -> dict:
        return (self.coordinator.data or {}).get(self._station_id, {})
