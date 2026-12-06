"""Neutral live markers for the existing HA device Activity panel."""

from collections.abc import Callable

from homeassistant.const import ATTR_DEVICE_ID
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers import device_registry as dr

from .const import CONF_STATION_ID, DOMAIN, SUBENTRY_STATION

EVENT_TYPE = "station_llm_activity"
_BRIDGE = "station-llm"
_STATIONS = frozenset({1, 2, 10})
_KINDS = {
    ("asr", "completed"): "recognition",
    ("tts", "executed"): "result",
    ("tts", "no_op"): "result",
    ("tts", "rejected"): "result",
    ("tts", "unavailable"): "result",
}
_MESSAGES = {
    "recognition": "Получено событие распознавания",
    "result": "Получен итог обработки",
}


@callback
def async_publish_activity(hass, entry, station_id: int, events: list[dict]) -> None:
    """Publish only for a matching device in this config entry and subentry."""
    if entry.unique_id != _BRIDGE or station_id not in _STATIONS:
        return
    device = dr.async_get(hass).async_get_device_by_identifier(
        (DOMAIN, f"{_BRIDGE}:{station_id}"), entry.entry_id
    )
    if device is None or device.disabled_by is not None:
        return
    subentry = entry.subentries.get(device.config_subentry_id)
    if (
        subentry is None
        or subentry.subentry_type != SUBENTRY_STATION
        or type(registered_id := subentry.data.get(CONF_STATION_ID)) is not int
        or registered_id != station_id
    ):
        return

    for row in events:
        if kind := _KINDS.get((row["stage"], row["state"])):
            hass.bus.async_fire(EVENT_TYPE, {ATTR_DEVICE_ID: device.id, "kind": kind})


@callback
def async_describe_events(hass: HomeAssistant, async_describe_event: Callable) -> None:
    """Register the event with the standard Logbook integration platform."""

    @callback
    def describe(event) -> dict[str, str]:
        kind = event.data.get("kind")
        if isinstance(kind, str) and (message := _MESSAGES.get(kind)):
            return {"name": "Станции", "message": message}
        return {}

    async_describe_event(DOMAIN, EVENT_TYPE, describe)
