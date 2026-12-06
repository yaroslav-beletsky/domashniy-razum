"""Правила снимка без зависимости от Home Assistant. Их проверяют тесты."""

from __future__ import annotations

from datetime import datetime
import re

READ_ONLY = ("model", "voice")
MODE_SCOPES = {"alfred_mode": "alfred.set", "brain": "brain.set"}
SENSORS = ("link", "last_activity", *READ_ONLY)
JOURNAL_EVENTS = frozenset({"voice.asr", "voice.final", "agent.start", "bridge.hello", "bridge.turn"})
JOURNAL_LIMIT = 8


def entities_for(station: dict, *, writes_enabled: bool = False, scopes: tuple[str, ...] = (),
                 voice_station_ids: tuple[int, ...] = ()) -> dict[str, list[str]]:
    """Голос в общем снимке — датчик; выбор через панель требует отдельного права."""
    caps = station.get("capabilities") or {}
    writable = writes_enabled is True
    return {
        "sensor": [*SENSORS, "journal", *(["events"] if "events.read" in scopes else [])],
        "select": [
            *(mode for mode, scope in MODE_SCOPES.items() if "settings.read" in scopes and scope in scopes),
            *(["agent"] if writable else []),
            *(["voice_select"] if voice_select_enabled(station.get("id"), scopes, voice_station_ids) else []),
        ],
        "number": ["volume"] if writable and caps.get("volume") is True else [],
        "button": [
            "reboot", "restart_bridge",
            *(["speech_test"] if writable and caps.get("speech_test") is True else []),
        ],
    }


def voice_select_enabled(station_id, scopes, voice_station_ids) -> bool:
    return type(station_id) is int and station_id in voice_station_ids and {"voice.read", "voice.set"}.issubset(scopes)


# Возможность колонки, заявленная панелью: голос она не меняет (нет прав на файл голоса).
# Это не связь и не ошибка адаптера. Учитывается только явное значение: пустой или
# непрочитанный документ — «нет данных», а не «не поддерживается».
VOICE_CONTROL_UNSUPPORTED = "unsupported"
VOICE_CONTROL_REASON = re.compile(r"[a-z][a-z0-9_]{0,63}", re.ASCII)


def voice_unsupported(document: object) -> bool:
    """Панель заявила для станции voice_control: "unsupported"."""
    return isinstance(document, dict) and document.get("voice_control") == VOICE_CONTROL_UNSUPPORTED


def voice_view(document: object) -> str | None:
    """Чем показать голос станции: "select" — выбор, "unsupported" — «Не поддерживается».

    None — документа нет (адаптер недоступен, голос не прочитался); показанное не меняется.
    """
    if not isinstance(document, dict):
        return None
    return "unsupported" if voice_unsupported(document) else "select"


# Пределы ожидания по контракту моста (8–24 с, шаг 1). Интеграция берёт их из ответа адаптера;
# эти значения — только пока адаптер лимита не отдал.
VOICE_BUDGET_MIN_S = 8
VOICE_BUDGET_MAX_S = 24


def voice_budget_ready(budget: object) -> bool:
    """Адаптер отдал пределы ожидания. Без них число и сброс недоступны, а не ошибка."""
    return isinstance(budget, dict) and type(budget.get("min_s")) is int and type(budget.get("max_s")) is int


def aware_datetime(value: object) -> datetime | None:
    """Момент времени из строки адаптера. Датчику с классом timestamp Core нужен datetime,
    а не строка: сырая строка роняет добавление сущности. Без таймзоны или с мусором — None."""
    if not isinstance(value, str):
        return None
    try:
        stamp = datetime.fromisoformat(value)
    except ValueError:
        return None
    return stamp if stamp.tzinfo is not None else None


def journal_lines(raw: object) -> list[dict[str, str]]:
    """Только публичные типы и время; без текста и meta, свежие строки первыми."""
    if not isinstance(raw, list):
        return []
    lines = []
    for row in raw[:JOURNAL_LIMIT]:
        if not isinstance(row, dict):
            continue
        event, at = row.get("event"), row.get("at")
        if not isinstance(event, str) or event not in JOURNAL_EVENTS or not isinstance(at, str):
            continue
        try:
            stamp = datetime.fromisoformat(at)
        except ValueError:
            continue
        if stamp.tzinfo is not None:
            lines.append({"event": event, "at": stamp.isoformat(timespec="milliseconds")})
    return lines


def subentry_taken(existing: list[dict], station_id: int, device: str) -> bool:
    """Повтор и по id, и по адресу. Два subentry с одним id не создаются."""
    for row in existing:
        if row.get("station_id") == station_id:
            return True
        if device and row.get("device") == device:
            return True
    return False


def display_name(row: dict) -> str:
    """Одно имя для подзаписи и устройства. Источник — name снимка адаптера.

    Агент хранит его как имя станции. Для 192.168.88.27 это «Гостинная»,
    с двумя «н»: так записано в базе, не опечатка интеграции.
    """
    name = row.get("name")
    if isinstance(name, str) and name.strip():
        return name.strip()
    station_id = row.get("id") if isinstance(row.get("id"), int) else row.get("station_id")
    if isinstance(station_id, int):
        return f"Станция {station_id}"
    return "Станция"


def import_stations(rows: list[dict], bridge_id: str) -> list[dict]:
    """Импорт без дубля по device. unique_id — пара мост и id станции."""
    seen: set[str] = set()
    imported = []
    for row in rows:
        device = str(row.get("device") or "")
        if not isinstance(row.get("id"), int) or device in seen or row["id"] in {item["station_id"] for item in imported}:
            continue
        seen.add(device)
        imported.append(
            {
                "station_id": row["id"],
                "device": device,
                "unique_id": f"{bridge_id}:{row['id']}",
                "title": display_name(row),
            }
        )
    return imported


def device_identifier(bridge_id: str, station_id: int) -> str:
    return f"{bridge_id}:{station_id}"


def entity_unique_id(bridge_id: str, station_id: int, key: str) -> str:
    return f"{bridge_id}:{station_id}:{key}"
