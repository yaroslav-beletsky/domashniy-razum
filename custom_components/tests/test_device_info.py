"""DeviceInfo берётся из среза исходника HA Core 2026.11.3, не из заглушки.

Срез — классы _DeviceInfoMapping и DeviceInfo из device_registry.py тега
2026.11.3. Целиком модуль не импортируется: он тянет реестр, attr и
относительные импорты ядра. Неизвестный аргумент вроде name_suggested
здесь падает так же, как на стенде.

Пакет homeassistant==2026.11.3 и pytest-homeassistant-custom-component
не подключены. Полный реестр устройств, применение default_name только при
пустом имени и MockConfigEntry этим прогоном не проверяются.
"""

from __future__ import annotations

import ast
from dataclasses import MISSING as dataclass_MISSING
from dataclasses import KW_ONLY as dataclass_KW_ONLY
from dataclasses import dataclass
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1] / "station_llm"
PIN = Path(__file__).resolve().parent / "ha-2026.11.3" / "device_registry.py"
HA_VERSION = "2026.11.3"
_SLICE = ("_DeviceInfoMapping", "DeviceInfo")


def _device_info_class():
    assert PIN.is_file(), f"нет исходника DeviceInfo {HA_VERSION}: {PIN}"
    source = PIN.read_text(encoding="utf-8")
    assert "name_suggested" not in source
    assert '"default_name": ("2027.9.0", "name")' in source
    tree = ast.parse(source)
    wanted = {*_SLICE, "_device_info_fields", "_DEPRECATED_DEVICE_INFO_PARAMETERS"}

    def _bound_name(node: ast.AST) -> str | None:
        if isinstance(node, (ast.ClassDef, ast.FunctionDef)):
            return node.name
        if isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
            return node.target.id
        if isinstance(node, ast.Assign):
            names = [target.id for target in node.targets if isinstance(target, ast.Name)]
            return names[0] if len(names) == 1 else None
        return None

    picked = [node for node in tree.body if _bound_name(node) in wanted]
    assert [_bound_name(node) for node in picked] == [
        "_DEPRECATED_DEVICE_INFO_PARAMETERS",
        *_SLICE[:1],
        "_device_info_fields",
        _SLICE[1],
    ]
    # Одна правка скачанного файла: except ValueError, TypeError в json_repr.
    # Срез DeviceInfo её не включает.
    assert "except (ValueError, TypeError)" in source
    assert "except ValueError, TypeError" not in source
    module = ast.Module(
        body=[
            ast.ImportFrom(
                module="dataclasses",
                names=[
                    ast.alias(name="KW_ONLY"),
                    ast.alias(name="MISSING"),
                    ast.alias(name="dataclass"),
                    ast.alias(name="fields", asname="dataclass_fields"),
                ],
                level=0,
            ),
            ast.ImportFrom(
                module="typing",
                names=[
                    ast.alias(name="TYPE_CHECKING"),
                    ast.alias(name="Any"),
                    ast.alias(name="ClassVar"),
                    ast.alias(name="override"),
                ],
                level=0,
            ),
            ast.ImportFrom(module="collections.abc", names=[ast.alias(name="Mapping")], level=0),
            ast.ImportFrom(module="operator", names=[ast.alias(name="attrgetter")], level=0),
            ast.Assign(
                targets=[ast.Name(id="UNDEFINED", ctx=ast.Store())],
                value=ast.Call(func=ast.Name(id="object", ctx=ast.Load()), args=[], keywords=[]),
            ),
            ast.Assign(
                targets=[ast.Name(id="UndefinedType", ctx=ast.Store())],
                value=ast.Name(id="object", ctx=ast.Load()),
            ),
            *picked,
        ],
        type_ignores=[],
    )
    ast.fix_missing_locations(module)
    namespace: dict[str, object] = {}
    exec(compile(module, str(PIN), "exec"), namespace)  # noqa: S102
    # Будущий импорт аннотаций в собранном модуле не включается, поэтому
    # маркер keyword-only остаётся строкой и первый dataclass делает его полем.
    # Собираем класс заново: поля и значения по умолчанию те же, маркер настоящий.
    broken = namespace["DeviceInfo"]
    annotations = {"_": dataclass_KW_ONLY}
    namespace_defaults = {}
    for field in broken.__dataclass_fields__.values():
        if field.name == "_":
            continue
        annotations[field.name] = field.type
        if field.default is not dataclass_MISSING:
            namespace_defaults[field.name] = field.default
    rebuilt = type(broken)(
        "DeviceInfo",
        (namespace["_DeviceInfoMapping"],),
        {"__annotations__": annotations, "__module__": __name__, **namespace_defaults},
    )
    rebuilt = dataclass(rebuilt, eq=False, repr=False, slots=True)
    return namespace["_device_info_fields"](rebuilt)


DeviceInfo = _device_info_class()


def test_pinned_source_is_home_assistant_2026_11_3() -> None:
    text = PIN.read_text(encoding="utf-8")
    assert "default_name" in text
    assert "name_suggested" not in text


def test_unknown_keyword_is_rejected_like_on_the_stand() -> None:
    with pytest.raises(TypeError, match="name_suggested"):
        DeviceInfo(
            identifiers={("station_llm", "bridge:1")},
            name_suggested="Кабинет",
        )


def test_entity_uses_default_name_not_name() -> None:
    source = (ROOT / "entity.py").read_text(encoding="utf-8")
    assert "name_suggested" not in source
    assert "default_name=" in source
    info = DeviceInfo(
        identifiers={("station_llm", "station-llm-test:1")},
        default_name="Кабинет",
        manufacturer="Яндекс",
        model="192.168.88.48-5555",
        suggested_area="Кабинет",
    )
    assert info.default_name == "Кабинет"
    assert "name" not in info
    assert info.manufacturer == "Яндекс"
    assert info.suggested_area == "Кабинет"
