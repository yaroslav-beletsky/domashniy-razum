# Recon: Glagol Protocol Deep Dive (Station 2018 / YNDX-0001)

**Date:** 2026-11-30
**Target:** 192.168.88.27 (Firmware 2.332.5.5)
**Source:** Agent "Glagol ADB direct" & "Diagnose adbd"

## 1. Структура пакета (Endpoint Protocol)

Стандартные команды через Glagol WebSocket часто игнорируются или возвращают ошибки парсинга. Выявлены следующие особенности формата:

- **Поле данных:** В кадре `endpoint_protocol_message` используется поле **`data`** (содержимое в base64), а НЕ `quasar_message_base64`.
- **Результат:** При использовании правильного поля `data` директива реально доходит до `endpoint_protocol_handler` (в логах maind: "Handling directive: quasmodromActivateCmd").

## 2. Ошибки парсинга и обработчики

Прошивка реагирует на разные типы сообщений по-разному:

| Тип сообщения | Реакция прошивки | Статус |
| :--- | :--- | :--- |
| `add_endpoint` (поле 9) | "Cannot parse protocol message" | ❌ Не парсится |
| `endpoint_sync` (поле 1) | Парсится успешно | ✅ |
| `add_capability` (поле 7) | Парсится успешно | ✅ |
| `add_capability_listener` (поле 3) | Парсится успешно | ✅ |

**Проблема после парсинга:**
Даже при успешном парсинге `endpoint_sync` возникает ошибка:
`handleEndpointSync … connection=NULL endpoint=NULL` → "Add endpoint without connection. Cache it."
Затем: `AddCapability failed for device (пусто)` → "Failed to find handler … for endpoint [DeviceID]".

**Гипотеза:**
Прошивка не может сопоставить сообщение с устройством, потому что не передано или неверно указано поле **`connection`**.
Ведётся перебор возможных полей для задания connection: `endpoint_id`, `device_id`, `connection`, `from_device_id`.

## 3. Аутентификация и Handshake

- **Токен:** JWT токен получается через OAuth (`account_storage.dat`) и запрос к `quasar.yandex.net/glagol/token`.
- **Handshake:** Станция (WebSocket++/0.8.2) шлёт служебный кадр `server_ping` ещё до завершения HTTP 101 и ждёт `pong`.
- **ConversationToken:** Должен лежать **в теле каждого сообщения**, а не в заголовке.
- **Библиотека:** Стандартный Python `websockets` может не подходить из-за специфики handshake (требует ручной обработки ping/pong на низком уровне).

## 4. Поддерживаемые команды (Firmware 2.332)

| Команда | Результат | Примечание |
| :--- | :--- | :--- |
| `softwareVersion` | SUCCESS | Возвращает версию |
| `setVolume` | SUCCESS | Меняет громкость |
| `serverAction` (reboot) | FAILURE | MEGAMIND_RUN, ErrorMegamindResponse (Code 512) |
| `sendText` | FAILURE | MEGAMIND_RUN |
| `endpoint_protocol_message` | SUCCESS | Пустой payload, но доходит до хендлера |
| `get_property` | UNSUPPORTED | Свойства не читаются |
| `get_config` | UNSUPPORTED | |
| `get_state` | UNSUPPORTED | |

## 5. Выводы

1. **ADB не открывается**, потому что команда не доходит до исполнителя в правильном формате.
2. Ключ к успеху — правильное заполнение поля `connection` в пакете `endpoint_sync`/`add_capability`.
3. Удалённая перезагрузка (`serverAction: reboot`) **не работает** на этой прошивке.
4. Для отладки нужен кастомный WebSocket-клиент, умеющий отвечать на `server_ping` до апгрейда соединения.
