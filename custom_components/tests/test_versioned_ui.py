"""Поведение платформ и координаторов на фикстурах, без запуска HA."""

import importlib
import sys
from types import ModuleType, SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from test_bridge_client import _client


@pytest.fixture
def ui(monkeypatch):
    class Coordinator:
        def __class_getitem__(cls, _):
            return cls

        def __init__(self, *args, update_interval, **kwargs):
            self.update_interval = update_interval
            self.last_update_success = True
            self.data = None
            self.config_entry = None
            self.listeners = []

        async def async_refresh(self):
            self.data = await self._async_update_data()
            for listener in self.listeners:  # как настоящий координатор: подписчики слышат каждый опрос
                listener()

        def async_add_listener(self, update_callback, context=None):
            self.listeners.append(update_callback)
            return lambda: None

    class Entity:
        def __class_getitem__(cls, _):
            return cls

        def __init__(self, coordinator):
            self.coordinator = coordinator

    class HAError(Exception):
        pass

    class Registry:
        """Реестр сущностей без HA: снимается только то, что платформа добавила, как у настоящего."""

        def __init__(self) -> None:
            self.known = {}
            self.removed = []

        def register(self, domain, platform, unique_id):
            self.known[unique_id] = f"{domain}.{platform}_{unique_id.replace(':', '_')}"

        def async_get_entity_id(self, domain, platform, unique_id):
            return self.known.get(unique_id)

        def async_remove(self, entity_id):
            self.removed.append(entity_id)
            self.known = {key: value for key, value in self.known.items() if value != entity_id}

    registry = Registry()
    # Пакеты-родители — тоже заглушки: интеграция пишет «from homeassistant.helpers import x».
    for package in ("homeassistant", "homeassistant.helpers", "homeassistant.components"):
        monkeypatch.setitem(sys.modules, package, ModuleType(package))
    for name, attrs in {
        "homeassistant.core": {"HomeAssistant": object, "callback": lambda function: function},
        "homeassistant.exceptions": {"HomeAssistantError": HAError},
        "homeassistant.const": {"EntityCategory": SimpleNamespace(DIAGNOSTIC="diagnostic"), "ATTR_DEVICE_ID": "device_id"},
        "homeassistant.config_entries": {"ConfigEntryState": SimpleNamespace(LOADED="loaded")},
        "homeassistant.components.select": {"SelectEntity": object},
        "homeassistant.components.number": {"NumberEntity": object},
        "homeassistant.components.button": {"ButtonEntity": object},
        "homeassistant.components.sensor": {"SensorEntity": object, "SensorDeviceClass": SimpleNamespace(ENUM="enum", TIMESTAMP="timestamp")},
        "homeassistant.helpers.update_coordinator": {"DataUpdateCoordinator": Coordinator, "UpdateFailed": HAError, "CoordinatorEntity": Entity},
        "homeassistant.helpers.entity_platform": {"AddEntitiesCallback": object},
        "homeassistant.helpers.device_registry": {"DeviceInfo": dict},
        "homeassistant.helpers.entity_registry": {"async_get": lambda hass: registry},
    }.items():
        module = ModuleType(name)
        vars(module).update(attrs)
        monkeypatch.setitem(sys.modules, name, module)
        parent, _, child = name.rpartition(".")
        monkeypatch.setattr(sys.modules[parent], child, module, raising=False)
    monkeypatch.setattr(sys.modules["station_llm"], "StationLlmConfigEntry", object, raising=False)
    names = ["coordinator", "entity", "select", "sensor", "number", "button"]
    try:
        modules = {name: importlib.import_module(f"station_llm.{name}") for name in names}
        yield SimpleNamespace(**modules, error=HAError, registry=registry)
    finally:
        for name in names:
            sys.modules.pop(f"station_llm.{name}", None)
            vars(sys.modules["station_llm"]).pop(name, None)


async def test_conflict_rereads_settings_without_second_post(ui):
    calls = []

    def handler(method, url, body):
        path = url.split(":4120", 1)[1]
        calls.append((method, path, body))
        if path == "/v1/stations":
            return 200, {"available": True, "stations": [{"id": 2}]}
        if method == "POST":
            return 409, {"error": {"type": "version_conflict"}}
        changed = any(call[0] == "POST" for call in calls)
        return 200, {"station": 2, "config_version": 8 if changed else 7,
                     "brain": "openclaw" if changed else "legacy", "options": {"brain": ["legacy", "openclaw"], "alfred_mode": ["off"]},
                     "permissions": ["settings.read", "brain.set"]}

    coordinator = ui.coordinator.StationLlmCoordinator(None, _client(handler), "test", (2,), frozenset({"settings.read", "brain.set", "alfred.set"}))
    await coordinator.async_refresh()
    subentry = SimpleNamespace(subentry_type="station", subentry_id="one", data={"station_id": 2})
    entry = SimpleNamespace(runtime_data=coordinator, data={"writes_enabled": False}, subentries={"one": subentry},
                            unique_id="test", async_on_unload=lambda remove: None)
    coordinator.async_add_listener = lambda callback: None
    entities = []
    await ui.select.async_setup_entry(None, entry, lambda rows, **kw: entities.extend(rows))
    assert [type(entity).__name__ for entity in entities] == ["BrainSelect"]
    select = entities[0]
    assert select.options == ["legacy", "openclaw"] and select.current_option == "legacy"
    with pytest.raises(ui.error, match="уже изменились"):
        await select.async_select_option("openclaw")
    assert select.current_option == "openclaw"
    assert [call for call in calls if call[0] == "POST"] == [
        ("POST", "/v1/stations/2/brain", {"brain": "openclaw", "base_version": 7})
    ]
    assert calls[-1][:2] == ("GET", "/v1/stations/2/settings")


async def test_events_use_independent_cursors_and_active_interval(ui, monkeypatch):
    now = [100.0]
    monkeypatch.setattr(ui.coordinator, "monotonic", lambda: now[0])

    async def events(station, cursor):
        if station == 2 and cursor == 0:
            return {"cursor": 7, "events": [{"stage": "llm", "state": "ok", "duration_ms": 19}]}
        return {"cursor": cursor, "events": []}

    client = SimpleNamespace(events=AsyncMock(side_effect=events))
    coordinator = ui.coordinator.StationEventsCoordinator(None, client, (1, 2))
    assert coordinator.update_interval.total_seconds() == 30
    await coordinator.async_refresh()
    assert coordinator.update_interval.total_seconds() == 2
    assert coordinator.data[1] == {"cursor": 0, "events": []}
    sensor = ui.sensor.EventsSensor(SimpleNamespace(events=coordinator), "bridge", 2)
    assert sensor.native_value == "llm: ok · 19 мс"
    assert sensor.extra_state_attributes["cursor"] == 7
    now[0] += 31
    await coordinator.async_refresh()
    assert coordinator.update_interval.total_seconds() == 30
    assert coordinator.data[2]["cursor"] == 7 and len(coordinator.data[2]["events"]) == 1
    assert [call.args for call in client.events.await_args_list] == [(1, 0), (2, 0), (1, 0), (2, 7)]


async def test_voice_select_subentries_real_catalog_and_confirmed_state(ui):
    options = {1: "jane", 2: "default", 10: "inherit"}
    posts, calls = [], []
    catalog = ["jane", "jane@good", "jane", "../other", "oksana"]

    def handler(method, url, body):
        path = url.split(":4120", 1)[1]
        if path == "/v1/stations":
            return 200, {"available": True, "stations": [{"id": i} for i in (1, 2, 10, 11)]}
        if path == "/v1/catalog":
            return 200, {"voices": [{"id": voice} for voice in catalog]}
        station = int(path.split("/")[3])
        if path.endswith("/voice-budget"):
            calls.append((method, body))
            override = body.get("override_s") if method == "PATCH" else None
            return 200, {"station_id": station, "default_s": 12, "override_s": override, "effective_s": override if override is not None else 12, "min_s": 8, "max_s": 24, "step_s": 1}
        assert path.endswith("/voice")
        if method == "POST":
            posts.append((station, body))
            if station == 2:
                return 502, {"error": {"type": "unconfirmed"}}
            options[station] = body["voice"]
        return 200, {"station": station, "option": options[station], "voice": "oksana" if options[station] == "inherit" else options[station]}

    subentries = {str(i): SimpleNamespace(subentry_type="station", subentry_id=str(i), data={"station_id": i}) for i in (1, 2, 10, 11)}
    args = (None, _client(handler), "test", (1, 2, 10, 11))
    coordinator = ui.coordinator.StationLlmCoordinator(*args, frozenset({"voice.read", "voice.set"}), frozenset({1, 2, 10}))
    await coordinator.async_refresh()
    entry = SimpleNamespace(runtime_data=coordinator, data={"writes_enabled": False}, subentries=subentries, unique_id="test",
                            async_on_unload=lambda remove: None)
    entities = {}
    add = lambda rows, config_subentry_id: entities.update({config_subentry_id: rows[0]})
    await ui.select.async_setup_entry(None, entry, add)
    assert set(entities) == {"1", "2", "10"}
    assert [entities[k].current_option for k in entities] == ["jane", "default", "inherit"]
    assert not posts  # опрос и создание сущностей не мигрируют default → oksana
    living = entities["10"]
    assert living.available and living.options == ["inherit", "default", "jane", "jane@good", "oksana"]
    assert getattr(living, "_attr_entity_category", None) is None
    assert living.extra_state_attributes["effective_voice"] == "oksana"
    await living.async_select_option("oksana")
    assert living.current_option == "oksana"  # несмотря на то же effective_voice, это теперь override
    assert living.extra_state_attributes["effective_voice"] == "oksana"
    assert entities["2"].current_option == "default"
    await living.async_select_option("default")
    assert living.current_option == "default"
    await living.async_select_option("inherit")
    assert living.current_option == "inherit"
    await living.async_select_option("jane@good")
    assert living.current_option == "jane@good" and entities["1"].current_option == "jane"
    with pytest.raises(ui.error, match="не подтвердила"):
        await entities["2"].async_select_option("jane")
    assert entities["2"].current_option == "default"
    with pytest.raises(ui.error, match="недоступно"):
        await living.async_select_option("not-in-catalog")
    catalog.remove("oksana")
    await coordinator.async_refresh()
    assert "oksana" not in living.options
    with pytest.raises(ui.error, match="недоступно"):
        await living.async_select_option("oksana")
    assert posts == [(10, {"voice": voice}) for voice in ("oksana", "default", "inherit", "jane@good")] + [(2, {"voice": "jane"})]

    budget = ui.number.VoiceBudgetNumber(coordinator, "test", 10)
    reset = ui.button.VoiceBudgetResetButton(coordinator, "test", 10)
    assert budget.available and budget.native_min_value == 8 and budget.native_max_value == 24
    assert budget.native_value == 12 and reset.available
    coordinator.data["voice_budget"][10] = {}
    assert budget.available is False
    coordinator.data["voice_budget"][10] = {"effective_s": 12}
    assert budget.available is False
    coordinator.data["voice_budget"][10] = {"station_id": 10, "default_s": 12, "override_s": None, "effective_s": 12, "min_s": 8, "max_s": 24, "step_s": 1}
    await budget.async_set_native_value(15)
    await reset.async_press()
    assert ("PATCH", {"override_s": 15}) in calls and ("PATCH", {"override_s": None}) in calls
    with pytest.raises(ui.error, match="недоступно"):
        await ui.number.VoiceBudgetNumber(coordinator, "test", 11).async_set_native_value(15)

    for scopes in (frozenset(), frozenset({"voice.read"})):
        entry.runtime_data = ui.coordinator.StationLlmCoordinator(*args, scopes, frozenset({1, 2, 10}))
        entities.clear()
        await ui.select.async_setup_entry(None, entry, add)
        assert not entities


async def test_declared_voice_control_switches_choice_for_diagnostic_state(ui):
    """Панель заявила «Не поддерживается»: выбор снят, вместо него датчик с причиной."""
    docs = {i: {"station": i, "option": "inherit", "voice": "oksana"} for i in (1, 2, 10)}
    posts = []

    def handler(method, url, body):
        path = url.split(":4120", 1)[1]
        if path == "/v1/stations":
            return 200, {"available": True, "stations": [{"id": i} for i in (1, 2, 10)]}
        if path == "/v1/catalog":
            return 200, {"voices": [{"id": "oksana"}]}
        station = int(path.split("/")[3])
        if method == "POST":
            posts.append((station, body))
            return 409, {"error": {"type": "voice_control_unsupported"}}
        if path.endswith("/voice-budget") or docs[station] is None:
            return 502, {"error": {"type": "upstream"}}
        return 200, docs[station]

    coordinator = ui.coordinator.StationLlmCoordinator(
        None, _client(handler), "test", (1, 2, 10), frozenset({"voice.read", "voice.set"}), frozenset({1, 2, 10}))
    await coordinator.async_refresh()
    subentries = {str(i): SimpleNamespace(subentry_type="station", subentry_id=str(i), data={"station_id": i}) for i in (1, 2, 10)}
    entry = SimpleNamespace(runtime_data=coordinator, data={"writes_enabled": False}, subentries=subentries, unique_id="test",
                            async_on_unload=lambda remove: None)
    added = []

    def collector(domain):
        def add(rows, config_subentry_id):
            for entity in rows:
                added.append(entity)
                ui.registry.register(domain, "station_llm", entity._attr_unique_id)
        return add

    chosen = lambda key: [e for e in added if getattr(e, "_attr_unique_id", None) == key]
    await ui.select.async_setup_entry(None, entry, collector("select"))
    await ui.sensor.async_setup_entry(None, entry, collector("sensor"))
    assert [len(chosen(f"test:{i}:voice_select")) for i in (1, 2, 10)] == [1, 1, 1] and not chosen("test:10:voice_control")
    assert ui.registry.removed == []  # обычный голос станции не трогает чужую сущность

    docs[10] = {"station": 10, "voice_control": "unsupported", "reason": "bridge_has_no_voice_control"}
    await coordinator.async_refresh()
    assert ui.registry.removed == ["select.station_llm_test_10_voice_select"]
    state = chosen("test:10:voice_control")[0]
    assert state.available and state.native_value == "unsupported"
    assert state.extra_state_attributes["reason"] == "bridge_has_no_voice_control"
    stale = chosen("test:10:voice_select")[0]
    assert stale.available is False
    with pytest.raises(ui.error, match="не поддерживается на этой колонке"):
        await stale.async_select_option("oksana")
    assert not posts  # записи до адаптера не дошло

    # Голос не прочитался или адаптер не ответил — «нет связи», а не «Не поддерживается»: показанное не меняется.
    docs[10] = None
    await coordinator.async_refresh()
    assert state.available is False and len(ui.registry.removed) == 1 and len(chosen("test:10:voice_select")) == 1
    coordinator.last_update_success = False
    assert state.available is False
    coordinator.last_update_success = True

    # Панель отозвала заявку: выбор возвращается на ту же подзапись, датчик снимается.
    docs[10] = {"station": 10, "option": "oksana", "voice": "oksana"}
    await coordinator.async_refresh()
    assert ui.registry.removed[1:] == ["sensor.station_llm_test_10_voice_control"]
    assert len(chosen("test:10:voice_control")) == 1 and len(chosen("test:10:voice_select")) == 2
    restored = chosen("test:10:voice_select")[1]
    assert restored.available and restored.current_option == "oksana"
    assert [chosen(f"test:{i}:voice_select")[0].current_option for i in (1, 2)] == ["inherit", "inherit"]
    assert not [e for i in (1, 2) for e in chosen(f"test:{i}:voice_control")]

    # Выбор ещё существует, а адаптер уже отвечает 409 voice_control_unsupported: короткая причина, без сырья.
    with pytest.raises(ui.error, match="не поддерживается на этой колонке"):
        await restored.async_select_option("oksana")
    assert posts == [(10, {"voice": "oksana"})]
