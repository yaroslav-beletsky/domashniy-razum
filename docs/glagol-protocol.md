# Локальный glagold-протокол станций (порт 1961) — разведка и механизм announce

Дата: 2026-11-13. Проверено вживую на Яндекс.Станция mini gen1 (M108SG41050E8K, .79),
Станция midi gen2 (U008ZS200V1E1K, .48), Station Max (M10YE45108XR8K, .56), Хаб Saturn
(S00200100J9HEW, .33).

## Транспорт

- `wss://<ip>:1961`, обязателен сабпротокол WebSocket `json`.
- Сервер — WebSocket++/0.8.2 (старые прошивки) и шлёт **нестандартный pre-101 кадр
  `server_ping`** до HTTP 101 — стандартные WS-клиенты (undici, ws) ломаются,
  фрейминг реализован вручную поверх TLS (`agent-service/src/mcp/glagol.ts`).
- Один входящий слот на станцию: при занятости сервер закрывает соединение
  (`{"type":"connect","result":"failure","reason":"occupied by another connection"}` на новых,
  просто CLOSE на старых).

## Аутентификация: conversationToken

Каждое сообщение несёт `conversationToken` — JWT (HS256, `iss=quasar-backend`, `aud=glagol`),
плюс `id` (uuid), `payload`, `sentTime` (ms).

**Ключевой вывод:** токен должен быть выпущен **для целевой станции** (`sub = deviceId цели`) —
сервер проверяет совпадение (ошибка `CheckToken.BadToken.DeviceIdMismatch` в бинарнике,
в логе старого glagold: `glagol_ws_server.cpp:362 Wrong client: Invalid token`).
Токен «для себя» (sub = client) отклоняется; без токена — тоже.

Где взять токен локально: `/data/quasar/gsdkTokens.json` на ЛЮБОЙ соседней колонке —
там лежат JWT для пиров (выдаются бэкендом на ~12 ч). Кэш станций (имя → deviceId + ip):
`/data/quasar/devices.json`. Оба читаются по adb (`agent-service/src/mcp/stations.ts`,
кэш 30 с). Токен для T ищется в кэше донора по `id == deviceId(T)`; протухшие
(до конца < 2 мин) не используем — станции сами ротируют кэш при связи друг с другом.

## Форматы сообщений

Хендшейк GSDK (`{deviceId, platform, token}` одним кадром) понимают только новые
прошивки (Saturn-Хаб); старые (mini 2022) его отвергают. Универсальный формат — AlexxIT
(`custom_components/yandex_station/core/yandex_glagol.py`): сразу
`{conversationToken, id, payload, sentTime}`, без отдельного хендшейка.

Команды (из бинарников maind): `ping`, `softwareVersion`, `sendText`, `serverAction`,
`getVolume`, `setVolume`, `play/pause/stop/next/prev/rewind`, `bluetooth`, `music`.

### Сервис-канал (плеер/громкость) — сверено живьём на midi gen2 .48 (2026-11-27)

Кадры станции (state-стрим, идёт в КАЖДОМ текстовом кадре):

```
{ "status": "SUCCESS", "state": {
    "playing": false,              // bool: играет ли плеер
    "volume": 0.3,                 // ДОЛЯ 0..1, станция хранит десятые (0.3 = 30 %)
    "playerState": { "title": "Move", "duration": 200 },  // объект ⟶ трек загружен; false ⟶ idle
    "aliceState": "IDLE", "canStop": false } }
```

- **ping — единственный читатель состояния**: `getVolume` на 0.332.1 отвечает
  `status:"UNSUPPORTED"`. Ответ на ping приходит ~10 мс: `{status:"SUCCESS", state}`.
- **Ак-кадр команды ≠ доказательство**: статусный кадр приходит ~10 мс со СТАРЫМ
  state; новый state — следующим кадром (~0.4 с для stop, ~1.8 с для play/next,
  ~5 с для холодного старта). Proof = state-кадр ПОСЛЕ команды с ожидаемым значением.
- **setVolume**: `{command:"setVolume", volume: ДОЛЯ}` — fraction 0..1 с округлением
  до десятых (как AlexxIT). Уставку квантовать к 10 %, иначе readback не сойдётся.
- **pause = stop**: команда `stop` ставит паузу, трек остаётся в `playerState`
  (playing:false + playerState ⟶ «paused»); отдельного «очистить очередь» нет.
- **Холодный idle → «включи музыку»**: `play` — no-op без загруженной очереди.
  Очередь поднимает serverAction-сценарий `personal_assistant.scenarios.player_continue`
  (update_form, resubmit:true) — до `playing:true` ~5 с. Проверено живьём.
- **Протокольный WS-ping `server_ping` каждые ~3.5 с** — обязательно отвечать pong.
  Фрейминг: `header + 4 БАЙТА МАСКИ + замаскированный payload`. Если маску в кадр
  не вставить, сервер размаскирует мусор → `consume error: Invalid UTF8` → WS CLOSE
  1007 (выглядит как «станция рвёт соединение на командах» — источник мнимого
  блокера 2026-11-27, виновата была проба, не станция).
- Один входящий слот на станцию; по окончании — чистый close 1000 (без него в
  maind.log копится `stream truncated`).

### Односторонний TTS (announce), без диалога

```
payload = {
  command: "serverAction",
  serverActionEventPayload: {
    type: "server_action",
    name: "update_form",
    payload: {
      form_update: {
        name: "personal_assistant.scenarios.quasar.iot.repeat_phrase",
        slots: [{ name: "phrase_to_repeat", optional: false, type: "string", value: TEXT }],
      },
      resubmit: true,
    },
  },
}
```

Сценарий «повтори фразу» озвучивает TEXT и уходит в IDLE (проверено: SPEAKING → IDLE,
нет хвоста LISTENING). Синтез — облачный speechkit (UniProxy), исполнение локальное,
NLU/диалог не задействованы. Работает одиночный `update_form` (предварительный запуск
сценария не нужен).

### sendText — полноценный диалог

`{command:"sendText", text}` уходит в облачный vins. Ответ приходит в `vinsResponse`
можно читать с того же соединения. **Важно:** на аккаунте владельца активен собственный
приватный навык (station-llm webhook), который перехватывает ВСЕ реплики — до штатного
IoT-NLU УДЯ они не доходят. Значит sendText **не годится** для управления устройствами.

## Совместимость (живые проверки)

| Станция | Платформа | Прошивка | glagol 1961 |
|---|---|---|---|
| mini gen1 .79 | M108SG… | 2022 (WebSocket++/0.8.2) | ✅ state-стрим, подтверждение SPEAKING |
| midi gen2 .48 | U008ZS… | 0.332.1 (2026-01) | ✅ state-стрим; плеер/громкость/холодный старт — сервис-канал (2026-11-27) |
| Station Max .56 | M10YE… | новая | ⚠️ токен принимает, но state не шлёт; TLS периодически виснет — отправка вслепую, без подтверждения |
| Хаб Saturn .33 | S002… | новая | только GSDK-хендшейк (`occupied by another connection`) |

Клиент `glagol.ts` умеет оба режима: ждёт первый текстовый кадр (быстрое подтверждение),
а если станция молчит > 0.8 с после ping (невалидный токен отсекается мгновенным CLOSE,
молчание = принят) — шлёт команду вслепую и помечает результат «без подтверждения».

## Интеграция

- `builtin__announce` (agent-service/src/mcp/builtins.ts) переписан на glagol:
  target (имя из devices.json) → resolveStation (adb) → glagolCommand(announcePayload).
  Env: `GLAGOL_PROBE=192.168.88.48:5555` (adb serial донора), `ADB_PATH` (необязателен,
  если adb в PATH). Без env — честный отказ «glagol не настроен».
- Проверено через `POST /admin/agents/:id/test`: агент home → announce на «Детскую»
  ok за ~0.5–2 с, фраза прозвучала (подтверждено логом maind).

## smart_home: ЛОКАЛЬНЫЙ инжект директив — РАБОТАЕТ (2026-11-15)

**Формат найден и подтверждён вживую на .48 (midi/Кабинет).** Свет (zigbee TS0011)
включается/выключается полностью локально — без облака, без токенов Яндекса.

Транспорт: server-событие `Push` (`TPush.Directives[]`) по aliced WS (uni.ws
через quasar-bridge на 127.0.0.1:8443). Директива:

```
TDirective{
  Type:       "client_action",
  Name:       "on_off_directive",
  EndpointId: <device_id>,        // iot_zigbee_47906071A538C1A4
  PayloadRaw: proto TOnOffCapability_TOnOffDirective{On: bool, Name: "on_off_directive"},
}
```

- `Name` в payload (поле 1000) **обязателен** — без него `ParseFailed`.
- `On:false` → ZCL `Command 0x00` (Off); `On:true` → `Command 0x01` (On);
  пустой payload = Off. Есть и `toggle_on_off_directive` (ZCL 0x02).
- Имена директив-хендлеров — snake_case (`on_off_directive`, `set_relative_level_directive`,
  `iot_sync_endpoints_directive`, …), маршрутизация — по `EndpointId` на эндпоинт устройства;
  `server_action` всегда уходит в `alice_request.*` → облако (AliceCapability) и локально
  не исполняется.
- Ground truth имён: `/data/quasar/data/zigbee/device.lmdb` (id+модель, без пользовательских имён).

Реализация в форке моста: `src/internal/bridge/iot_inject.go` (инжектор `iot.cases`,
поля `via/endpoint_id/payload_b64`), дамперы Push/SyncPush в `native.go`.

### Интеграция: builtin__smart_home (agent-service) — РАБОТАЕТ (2026-11-15)

- `agent-service/src/mcp/quasar-local.ts` + переписанный `BUILTIN_SMART_HOME`
  (builtins.ts). Путь полностью локальный: adb push кейса в `iot.cases` форка моста
  → мост шлёт Push-директиву → maind исполняет → подтверждения читаются обратно:
  `iot_case_result` (service.log) + `completed=SUCCESS` (daemons_logs/maind.log).
  Пейлоады собираются руками (wire format): on/off = `on_off_directive` (+field1 varint
  для On), toggle = `toggle_on_off_directive` (payload из одного Name).
- Список устройств: `device.lmdb` хаба читается через `adb shell base64` (exec-out на
  станциях отдаёт «error: closed», shell cat манглит CRLF) и парсится эвристически:
  id `iot_zigbee_<hex>` + модель рядом (TS0011, vendor `_TZ3000_…`). Пользовательских
  имён локально нет — матчинг по подстроке id/модели; не найдено → список доступных.
- action=list без target отдаёт список. serial: колонка из контекста запроса
  (`device` нормализуется host-port → host:port), fallback — GLAGOL_PROBE.
- Проверено вживую на midi: list ~0.8 с, toggle ~1–2 с с подтверждением исполнения
  из maind.log; brightness на TS0011 честно возвращает «нет хендлера на эндпоинте».
- Требование: на хабе развёрнут форк моста (иначе точный диагноз по md5: «оригинальный
  бинарь»). После проверки стенд откачен к оригиналу (md5 = `.orig`).

### Brightness: частично (2026-11-15)

`set_relative_level_directive` есть в strings maind, пейлоад `TTransitionLevelDirective`
собирается как {Level(0–254), Name} (аналог on_off) — но подтверждён только до уровня
роутинга: на TS0011 (выключатель без диммера) maind честно отвечает
`Failed to find handler for directive … for endpoint …`. Разбор полей пейлоада на
реальном диммере — следующий шаг.

Ограничения: требуется форк моста на хабе (инъекция в aliced WS); имена устройств
локально нет — матчинг по id из device.lmdb; типы директив кроме on_off пока не перебраны
(brightness и т.п. — по аналогии, имена из strings maind: `set_relative_level_directive`,
`set_temperature_k_directive`, …).

### Исторический контекст (облачный путь, отложен)

Выбранный ранее путь — официальный Platform API УДЯ (`api.iot.yandex.net`, Bearer,
scope `iot:view`+`iot:control`), реализация `agent-service/src/mcp/yandex-iot.ts`.
С инжектом локального формата облачный путь для on/off больше не нужен — оставлен
как fallback и для устройств, недоступных хабу локально. Инструкция по OAuth:
**docs/smart-home-yandex.md**. Временные артефакты стенда откачены, в репо не закоммичено.

### Почему раньше казалось, что «чисто локально нельзя» (снятые заблуждения)

- `devices_action` диалоговым каналом не ходит — верно, но исполнение идёт НЕ devices_action,
  а прямой директивой `on_off_directive` на эндпоинт устройства.
- «Внешнего инжекта нет» — неверно: server Push по aliced WS maind принимает и исполняет
  (проверено: `routeDirective on_off_directive via OnOffCapability` → ZCL-команда).
- Голосовой канал облака для станции с 13.11 ~18:45 UTC мёртв (тишина на любой запрос,
  воспроизведено на оригинальном бинаре моста — форк не виноват); push/sync по тому же
  upstream живы. На живую съёмку формата это не влияло — формат собран перебором
  по strings maind + реакциям `Failed to find handler` / `ParseFailed`.

Архивные детали стенда (съём, попытки, panic/фикс ack ctx) — в git-истории форка моста
(uncommitted) и логах сессии.
