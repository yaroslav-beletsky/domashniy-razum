"""Манифест и строки ставятся в HA 2026.11 без правок ядра."""

from __future__ import annotations

import ast
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1] / "station_llm"


def _json(name: str) -> dict:
    return json.loads((ROOT / name).read_text(encoding="utf-8"))


def test_manifest_is_config_flow_hub() -> None:
    manifest = _json("manifest.json")
    assert manifest["domain"] == "station_llm"
    assert manifest["config_flow"] is True
    assert manifest["integration_type"] == "hub"
    assert manifest["iot_class"] == "local_polling"
    assert manifest["requirements"] == []
    assert manifest["version"] == "0.3.3"


def test_strings_cover_auth_duplicate_and_add_station() -> None:
    strings = _json("strings.json")
    errors = strings["config"]["error"]
    assert {"invalid_auth", "cannot_connect", "unknown"} <= set(errors)
    subentry = strings["config_subentries"]["station"]
    assert subentry["initiate_flow"]["user"]
    assert "already_configured" in subentry["abort"]
    assert "rejected" in subentry["error"]
    assert "verify_ssl" not in strings["config"]["step"]["user"]["data"]
    assert "ca_pem" in strings["config"]["step"]["user"]["data"]


def test_custom_component_ships_translations_not_only_strings() -> None:
    """HA читает подписи кастомной интеграции из translations/, не из strings.json."""
    strings = _json("strings.json")
    for lang in ("en", "ru"):
        translated = _json(f"translations/{lang}.json")
        assert _keys(translated) == _keys(strings)
        assert "[%key:" not in json.dumps(translated)
    russian = _json("translations/ru.json")
    assert russian["config"]["error"]["cannot_connect"] == (
        "Адаптер недоступен или сертификат не сошёлся."
    )
    labels = russian["config"]["step"]["user"]["data"]
    assert labels["host"] != "host"
    assert labels["token"] != "token"
    assert labels["ca_pem"] != "ca_pem"


def _keys(value: object) -> set[str]:
    found: set[str] = set()

    def walk(node: object, prefix: str) -> None:
        if isinstance(node, dict):
            for key, child in node.items():
                walk(child, f"{prefix}.{key}" if prefix else key)
        else:
            found.add(prefix)

    walk(value, "")
    return found


def test_voice_labels_distinguish_oksana_from_both_default_modes() -> None:
    for name in ("strings.json", "translations/ru.json"):
        assert _json(name)["entity"]["select"]["station_voice"]["state"] == {
            "inherit": "Как у агента",
            "default": "По умолчанию у синтезатора",
            "oksana": "Оксана",
        }


def test_config_flow_uses_subentry_api() -> None:
    source = (ROOT / "config_flow.py").read_text(encoding="utf-8")
    tree = ast.parse(source)
    imported = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.ImportFrom) and node.module == "homeassistant.config_entries":
            imported.update(alias.name for alias in node.names)
    assert {"ConfigFlow", "ConfigSubentryFlow", "ConfigEntry"} <= imported
    assert "async_get_supported_subentry_types" in source
    assert '"station"' in (ROOT / "const.py").read_text(encoding="utf-8")
