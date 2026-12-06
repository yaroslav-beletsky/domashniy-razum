"""Авторизованная HA WebSocket-подписка; токен моста остаётся на сервере."""

from __future__ import annotations

import asyncio
from contextlib import aclosing

import probatio as vol
from homeassistant.components import websocket_api
from homeassistant.config_entries import ConfigEntryState

from .bridge import BridgeApiError, BridgeError, TURN_CURSOR
from .const import DOMAIN


async def stop_entry_streams(hass, entry_id):
    """Cancel and await only tasks belonging to the unloading entry."""
    tasks = tuple(hass.data[DOMAIN].get("turn_stream_entries", {}).get(entry_id, ()))
    for task in tasks:
        task.cancel()
    if tasks:
        await asyncio.gather(*tasks, return_exceptions=True)


@websocket_api.websocket_command({
    vol.Required("type"): f"{DOMAIN}/turn_stream",
    vol.Required("entry_id"): str,
    vol.Required("station_id"): vol.All(int, vol.Range(min=1, max=2_147_483_647)),
    vol.Optional("cursor"): vol.All(str, vol.Match(TURN_CURSOR.pattern + r"\Z")),
})
@websocket_api.require_admin
@websocket_api.async_response
async def subscribe(hass, connection, msg):
    entry = hass.config_entries.async_get_entry(msg["entry_id"])
    station = msg["station_id"]
    coordinator = getattr(entry, "runtime_data", None)
    if (type(station) is not int or entry is None or entry.domain != DOMAIN or entry.state is not ConfigEntryState.LOADED
        or msg["entry_id"] in hass.data[DOMAIN].get("turn_stream_unloading", ())
        or coordinator is None or "turns.read" not in coordinator.scopes or station not in coordinator.station_ids):
        connection.send_error(msg["id"], "forbidden", "нет доступа к потоку станции")
        return

    # Ограничиваем долгоживущие подписки на соединение. Разные пользователи
    # дополнительно ограничены лимитом upstream на станцию.
    active = hass.data[DOMAIN].setdefault("turn_stream_connections", {})
    count = active.get(connection, 0)
    if count >= 4:
        connection.send_error(msg["id"], "limit_reached", "слишком много потоков")
        return
    active[connection] = count + 1
    command = msg["id"]

    async def pump():
        interrupted = "closed"
        try:
            async with aclosing(coordinator.client.turn_stream(station, msg.get("cursor"))) as stream:
                async for item in stream:
                    connection.send_event(command, item)
        except BridgeApiError as err:
            if err.status in (401, 403, 404):
                interrupted = "unavailable"
        except BridgeError:
            pass
        finally:
            if command in connection.subscriptions:
                connection.send_event(command, {"type": interrupted})

    task = entry.async_create_background_task(hass, pump(), "station_llm_turn_stream", eager_start=False)
    entries = hass.data[DOMAIN].setdefault("turn_stream_entries", {})
    entries.setdefault(msg["entry_id"], set()).add(task)
    released = False
    cancel = task.cancel

    def finished(_):
        nonlocal released
        if released:
            return
        released = True
        if connection.subscriptions.get(command) is cancel:
            connection.subscriptions.pop(command)
        tracked = entries[msg["entry_id"]]
        tracked.discard(task)
        if not tracked:
            del entries[msg["entry_id"]]
        if active[connection] == 1:
            del active[connection]
        else:
            active[connection] -= 1

    task.add_done_callback(finished)
    connection.subscriptions[command] = cancel
    connection.send_result(command)
