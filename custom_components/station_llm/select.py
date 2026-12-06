"""Управление станцией: режим Alfred, мозг, агент и голос."""

from __future__ import annotations

from homeassistant.components.select import SelectEntity
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from . import StationLlmConfigEntry
from .bridge import BridgeApiError, BridgeConnectionError, BridgeError
from .const import CONF_STATION_ID, CONF_WRITES, SUBENTRY_STATION
from .entity import StationEntity, VoiceViewEntities
from .model import voice_unsupported


async def async_setup_entry(
    hass: HomeAssistant, entry: StationLlmConfigEntry, async_add_entities: AddEntitiesCallback
) -> None:
    coordinator = entry.runtime_data
    writes = entry.data.get(CONF_WRITES) is True
    agents = await _agents(coordinator) if writes else []
    pending = {}
    for subentry in entry.subentries.values():
        if subentry.subentry_type != SUBENTRY_STATION:
            continue
        station_id = int(subentry.data[CONF_STATION_ID])
        if writes:
            async_add_entities([AgentSelect(coordinator, entry.unique_id, station_id, agents)],
                               config_subentry_id=subentry.subentry_id)
        for cls in (AlfredSelect, BrainSelect):
            if {"settings.read", cls.scope} <= coordinator.scopes:
                pending[station_id, cls] = subentry.subentry_id

    def add_permitted_modes() -> None:
        for (station_id, cls), subentry_id in list(pending.items()):
            if cls.scope in coordinator.settings(station_id).get("permissions", ()):
                async_add_entities([cls(coordinator, entry.unique_id, station_id)], config_subentry_id=subentry_id)
                del pending[station_id, cls]

    add_permitted_modes()
    if pending:
        entry.async_on_unload(coordinator.async_add_listener(add_permitted_modes))

    # «Голос станции» не предлагают станции, для которой панель заявила «Не поддерживается»:
    # вместо выбора сенсорная платформа показывает диагностическое состояние.
    voice = VoiceViewEntities(
        hass, entry, coordinator, domain="select", key="voice_select", view="select", default=True,
        factory=lambda station_id: VoiceSelect(coordinator, entry.unique_id, station_id),
        async_add_entities=async_add_entities,
    )
    voice.apply()
    entry.async_on_unload(coordinator.async_add_listener(voice.apply))


async def _agents(coordinator) -> list[dict]:
    try:
        raw = await coordinator.client.catalog()
    except BridgeError:
        raw = {}
    return [item for item in raw.get("agents") or [] if isinstance(item, dict) and isinstance(item.get("id"), int)]


class _StationSelect(StationEntity, SelectEntity):
    _field = ""

    def __init__(self, coordinator, bridge_id: str, station_id: int, options: list[str]) -> None:
        super().__init__(coordinator, bridge_id, station_id, self._field)
        self._attr_options = options or ["unknown"]

    @property
    def current_option(self) -> str | None:
        row = self.station
        if not row:
            return None
        value = row.get(self._field)
        if value in self._attr_options:
            return value
        return "unknown" if "unknown" in self._attr_options else None

    async def _write(self, option: str) -> None:
        raise NotImplementedError

    async def async_select_option(self, option: str) -> None:
        if not self.available or option not in self._attr_options:
            raise HomeAssistantError("Переключение недоступно")
        try:
            await self._write(option)
        except BridgeError:
            raise HomeAssistantError("Адаптер не подтвердил переключение") from None
        await self.coordinator.async_request_refresh()


class _VersionedSelect(StationEntity, SelectEntity):
    _field: str
    scope: str

    def __init__(self, coordinator, bridge_id: str, station_id: int) -> None:
        super().__init__(coordinator, bridge_id, station_id, self._field)

    @property
    def settings(self) -> dict:
        return self.coordinator.settings(self._station_id)

    @property
    def options(self) -> list[str]:
        return self.settings.get("options", {}).get(self._field, [])

    @property
    def current_option(self) -> str | None:
        value = self.settings.get(self._field)
        return value if value in self.options else None

    @property
    def available(self) -> bool:
        return super().available and self.scope in self.settings.get("permissions", ()) and bool(self.options)

    async def async_select_option(self, option: str) -> None:
        if not self.available or option not in self.options:
            raise HomeAssistantError("Переключение недоступно")
        version = self.settings["config_version"]
        try:
            await self._write(option, version)
        except BridgeApiError as err:
            if err.version_conflict:
                await self.coordinator.async_refresh()
                raise HomeAssistantError("Настройки уже изменились. Проверьте текущее значение и выберите снова") from None
            raise HomeAssistantError("Адаптер не подтвердил переключение") from None
        except BridgeError:
            raise HomeAssistantError("Адаптер не подтвердил переключение") from None
        await self.coordinator.async_refresh()


class AlfredSelect(_VersionedSelect):
    _field = "alfred_mode"
    _attr_name = "Режим Alfred"
    scope = "alfred.set"

    async def _write(self, option: str, version: int) -> None:
        await self.coordinator.client.set_alfred_mode(self._station_id, option, version)


class BrainSelect(_VersionedSelect):
    _field = "brain"
    _attr_name = "Мозг"
    scope = "brain.set"

    async def _write(self, option: str, version: int) -> None:
        await self.coordinator.client.set_brain(self._station_id, option, version)


class VoiceSelect(StationEntity, SelectEntity):
    _attr_name = "Голос станции"
    _attr_translation_key = "station_voice"

    def __init__(self, coordinator, bridge_id: str, station_id: int) -> None:
        super().__init__(coordinator, bridge_id, station_id, "voice_select")

    @property
    def _voice_state(self) -> dict:
        return (self.coordinator.data or {}).get("voice", {}).get(self._station_id, {})

    @property
    def options(self) -> list[str]:
        return (self.coordinator.data or {}).get("voice_options", [])

    @property
    def current_option(self) -> str | None:
        value = self._voice_state.get("option")
        return value if value in self.options else None

    @property
    def available(self) -> bool:
        return super().available and bool(self._voice_state) and bool(self.options) and not voice_unsupported(self._voice_state)

    @property
    def extra_state_attributes(self) -> dict:
        return {**super().extra_state_attributes, "effective_voice": self._voice_state.get("voice")}

    async def async_select_option(self, option: str) -> None:
        if voice_unsupported(self._voice_state):
            raise HomeAssistantError("Смена голоса не поддерживается на этой колонке")
        if not self.available or option not in self.options:
            raise HomeAssistantError("Переключение голоса недоступно")
        try:
            await self.coordinator.client.voice(self._station_id, option)
        except BridgeConnectionError as err:
            await self.coordinator.async_refresh()
            timed_out = "не ответил вовремя" in str(err)
            raise HomeAssistantError("Колонка не ответила вовремя" if timed_out else "Адаптер недоступен") from None
        except BridgeApiError as err:
            await self.coordinator.async_refresh()
            if err.code == "voice_write_rejected":
                raise HomeAssistantError("Колонка не приняла голос") from None
            if err.code == "voice_unconfirmed":
                raise HomeAssistantError("Выбор не подтверждён") from None
            if err.code == "voice_control_unsupported":
                raise HomeAssistantError("Смена голоса не поддерживается на этой колонке") from None
            raise HomeAssistantError("Панель не подтвердила смену голоса. Проверьте текущее значение") from None
        except BridgeError:
            await self.coordinator.async_refresh()
            raise HomeAssistantError("Панель не подтвердила смену голоса. Проверьте текущее значение") from None
        await self.coordinator.async_refresh()
        if self._voice_state.get("option") is None:
            raise HomeAssistantError("Выбор не подтверждён")


class AgentSelect(_StationSelect):
    _field = "agent"
    _attr_name = "Агент"

    def __init__(self, coordinator, bridge_id: str, station_id: int, agents: list[dict]) -> None:
        self._agents = {str(item["id"]): item.get("slug") or str(item["id"]) for item in agents}
        labels = list(self._agents.values()) or ["нет"]
        super().__init__(coordinator, bridge_id, station_id, labels)
        self._by_label = {label: int(agent_id) for agent_id, label in self._agents.items()}

    @property
    def current_option(self) -> str | None:
        row = self.station
        if not row or not row.get("agent"):
            return None
        slug = row["agent"].get("slug")
        return slug if slug in self._attr_options else None

    async def _write(self, option: str) -> None:
        agent_id = self._by_label.get(option)
        if agent_id is None:
            return
        await self.coordinator.client.bind_agent(self._station_id, agent_id)
