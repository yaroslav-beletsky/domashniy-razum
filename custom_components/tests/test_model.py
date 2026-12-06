"""Снимок станций без Home Assistant."""

from __future__ import annotations

import ast
import importlib.util
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1] / "station_llm"


def _load(name: str, filename: str):
    spec = importlib.util.spec_from_file_location(name, ROOT / filename)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


model = _load("station_llm_model", "model.py")
from fixtures import BRIDGE_ID, STATIONS  # noqa: E402

device_identifier = model.device_identifier
entities_for = model.entities_for
entity_unique_id = model.entity_unique_id
import_stations = model.import_stations


def test_import_keeps_stations_1_2_10_without_duplicate() -> None:
    imported = import_stations(STATIONS, BRIDGE_ID)
    assert [row["station_id"] for row in imported] == [1, 2, 10]
    assert len({row["device"] for row in imported}) == 3


def test_repeat_of_same_device_does_not_create_second() -> None:
    doubled = STATIONS + [STATIONS[2]]
    imported = import_stations(doubled, BRIDGE_ID)
    assert [row["station_id"] for row in imported] == [1, 2, 10]
    guest = next(row for row in imported if row["device"] == "192.168.88.27-5555")
    assert guest["station_id"] == 10
    assert guest["unique_id"] == "station-llm-test:10"


def test_unique_id_is_bridge_and_station_not_ip_or_room() -> None:
    identifier = device_identifier(BRIDGE_ID, 10)
    assert "192.168.88.27" not in identifier
    assert "Гостинная" not in identifier
    assert entity_unique_id(BRIDGE_ID, 10, "link") == "station-llm-test:10:link"
    assert entity_unique_id(BRIDGE_ID, 1, "link") != entity_unique_id(BRIDGE_ID, 10, "link")


def test_model_and_voice_are_sensors_not_selects() -> None:
    for row in STATIONS:
        kinds = entities_for(row)
        assert "model" in kinds["sensor"]
        assert "voice" in kinds["sensor"]
        assert "model" not in kinds["select"]
        assert "voice" not in kinds["select"]
        assert row["model"]["source"] == "agent"


def test_volume_and_speech_only_when_announced_and_writes_on() -> None:
    for row in STATIONS:
        kinds = entities_for(row, writes_enabled=True)
        assert kinds["number"] == []
        assert kinds["button"] == ["reboot", "restart_bridge"]
    supported = {**STATIONS[2], "capabilities": {"volume": True, "speech_test": True}}
    assert entities_for(supported, writes_enabled=False)["number"] == []
    assert "speech_test" not in entities_for(supported, writes_enabled=False)["button"]
    kinds = entities_for(supported, writes_enabled=True)
    assert kinds["number"] == ["volume"]
    assert kinds["button"] == ["reboot", "restart_bridge", "speech_test"]


def test_mode_selects_require_scopes_not_legacy_writes() -> None:
    kinds = entities_for(STATIONS[0], writes_enabled=False)
    assert kinds["select"] == []
    assert entities_for(STATIONS[0], writes_enabled=True)["select"] == ["agent"]
    assert entities_for(STATIONS[0], scopes=("settings.read", "alfred.set"))["select"] == ["alfred_mode"]
    assert entities_for(STATIONS[0], scopes=("brain.set",))["select"] == []
    scopes = ("voice.read", "voice.set")
    assert entities_for(STATIONS[0], scopes=scopes, voice_station_ids=(1,))["select"] == ["voice_select"]
    assert entities_for(STATIONS[0], scopes=scopes, voice_station_ids=(2,))["select"] == []


def test_repeat_by_station_id_is_taken_even_with_another_device() -> None:
    existing = import_stations(STATIONS, BRIDGE_ID)
    assert model.subentry_taken(existing, 10, "192.168.88.41-5555") is True
    assert model.subentry_taken(existing, 11, "192.168.88.27-5555") is True
    assert model.subentry_taken(existing, 11, "192.168.88.41-5555") is False


def test_platforms_follow_the_same_rule() -> None:
    select_tree = ast.parse((ROOT / "select.py").read_text(encoding="utf-8"))
    classes = [node.name for node in ast.walk(select_tree) if isinstance(node, ast.ClassDef)]
    assert {"AlfredSelect", "BrainSelect", "AgentSelect", "VoiceSelect"} <= set(classes)
    assert not any("Model" in name for name in classes)
    number_source = (ROOT / "number.py").read_text(encoding="utf-8")
    button_source = (ROOT / "button.py").read_text(encoding="utf-8")
    assert '"volume"' in number_source
    assert '"speech_test"' in button_source
    sensor_source = (ROOT / "sensor.py").read_text(encoding="utf-8")
    assert "offline" not in sensor_source


def test_device_name_is_suggested() -> None:
    source = (ROOT / "entity.py").read_text(encoding="utf-8")
    # HA Core 2026.11.3: name перезаписывает карточку, default_name — только пустое имя.
    assert "default_name=suggested" in source
    assert "name_suggested" not in source
    assert "\n            name=suggested" not in source
    assert "display_name(" in source


def test_display_name_is_the_agent_station_name() -> None:
    guest = next(row for row in STATIONS if row["id"] == 10)
    assert model.display_name(guest) == "Гостинная"
    assert import_stations([guest], BRIDGE_ID)[0]["title"] == "Гостинная"
    child = next(row for row in STATIONS if row["id"] == 2)
    assert model.display_name(child) == "Детская"
    assert model.display_name({"id": 4, "name": "  "}) == "Станция 4"


def test_entities_are_added_to_the_subentry() -> None:
    source = (ROOT / "entity.py").read_text(encoding="utf-8")
    # HA 2026.11.3 не читает config_subentry_id с сущности.
    assert "_attr_config_subentry_id" not in source
    assert 'icon = "mdi:speaker"' in source
    for filename in ("sensor.py", "select.py", "number.py", "button.py"):
        text = (ROOT / filename).read_text(encoding="utf-8")
        assert "config_subentry_id=subentry.subentry_id" in text


def test_power_buttons_exist_while_writes_are_off() -> None:
    kinds = entities_for(STATIONS[0], writes_enabled=False)
    assert kinds["button"] == ["reboot", "restart_bridge"]
    button = (ROOT / "button.py").read_text(encoding="utf-8")
    assert "class RebootButton" in button
    assert "class RestartBridgeButton" in button
    assert "client.reboot" in button
    assert "client.restart_bridge" in button
    init = (ROOT / "__init__.py").read_text(encoding="utf-8")
    assert "async_update_subentry(entry, subentry, title=title)" in init


def test_journal_sensor_is_always_present() -> None:
    kinds = entities_for(STATIONS[0], writes_enabled=False)
    assert "journal" in kinds["sensor"]
    sensor = (ROOT / "sensor.py").read_text(encoding="utf-8")
    assert "class JournalSensor" in sensor
    assert "mdi:text-box-outline" in sensor


def test_brand_folder_holds_the_icon() -> None:
    brand = ROOT / "brand"
    assert (brand / "icon.png").is_file()
    assert (brand / "logo.png").is_file()


def test_add_station_is_hidden_while_writes_are_off() -> None:
    source = (ROOT / "config_flow.py").read_text(encoding="utf-8")
    assert 'config_entry.data.get(CONF_WRITES) is not True' in source
    assert "return {}" in source
