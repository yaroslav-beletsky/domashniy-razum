# Умный дом Яндекса для агента (builtin__smart_home)

Инструмент `builtin__smart_home` в agent-service управляет устройствами Умного
дома Яндекса через официальный Platform API: `https://api.iot.yandex.net`
(дока: https://yandex.ru/dev/dialogs/smart-home/doc/ru/concepts/platform-protocol.html).

## Почему через облако, а не «чисто локально»

Исследование (2026-11-13, см. docs/glagol-protocol.md и историю ниже) показало:

- Локального входа для IoT-директив у колонки нет: `devices_action` через
  диалоговый канал (uni.ws, quasar-bridge) **не ходит** — на живой команде
  «выключи свет» облако вернуло только tts_play_placeholder, само действие
  пришло на хаб отдельным каналом (realtime push). Инжект в AliceResponse
  бессмысленен — исполнителя там нет.
- Прямые IoT-вызовы колонки (`POST /set_device_capability` на quasar.yandex.net)
  подписаны (`X-Quasar-Signature`, SigV4-подобная схема) — без ключа подписи
  воспроизвести нельзя.
- Станционный OAuth-токен (y0__ из памяти glagold) для IoT API не подходит:
  `api.iot.yandex.net` отвечает `Forbidden` (нет scope iot:view/iot:control).

Итог: единственный поддерживаемый путь — официальный OAuth с нужными scope.
Команда всё равно исполняется на хабе (zigbee NCP колонки), но дорога к ней
идёт через облако Яндекса. Задержка ~0.3–1.5 с, что укладывается в бюджет.

## Одноразовая настройка (владелец, ~5 минут, нужен браузер)

1. Зарегистрировать приложение: https://oauth.yandex.ru/client/new/
   - Название: любое (например `station-llm-iot`).
   - Платформа: «Веб-сервиси» (галочка).
   - Callback URL: `http://oauth.yandex.ru/verification_code` (код покажет на странице).
   - Доступ к данным: **`iot:view` и `iot:control`**.
2. Открыть в браузере (под своим аккаунтом Яндекса):
   ```
   https://oauth.yandex.ru/authorize?response_type=code&client_id=<CLIENT_ID>&force_confirm=yes&scope=iot:view%20iot:control
   ```
   После редиректа скопировать `code=` из адресной строки (или со страницы).
3. Обменять код на токен (curl; CLIENT_ID и CLIENT_SECRET — со страницы приложения):
   ```
   curl -H "Authorization: Basic $(echo -n '<CLIENT_ID>:<CLIENT_SECRET>' | base64)" \
        -d "grant_type=authorization_code&code=<CODE>" \
        https://oauth.yandex.ru/token
   ```
   Ответ: `{"access_token": "AQAAAA...", "refresh_token": "...", "expires_in": ...}`.
   `access_token` живёт около года; продление — `grant_type=refresh_token`.
4. Положить `access_token` на место:
   ```
   # на Mac mini (192.168.88.207), в конец agent-service/secrets/agent/service.env
   QUASAR_IOT_TOKEN=AQAAAA...
   chmod 600 agent-service/secrets/agent/service.env
   ```
5. Рестартнуть agent-service (env читается на старте):
   ```
   pkill -f 'node dist/index.js'   # или kill <pid>
   cd agent-service && nohup bash -c 'set -a; . secrets/agent/service.env; set +a; exec node dist/index.js' >> /private/tmp/agent-service-local.log 2>&1 &
   ```

Проверка без голоса: `POST /admin/agents/1/test` с промптом «Выключи свет» —
в SSE должен быть `tool_call builtin__smart_home ok:true`.

## Что умеет инструмент

- `action`: `on` | `off` | `toggle` | `brightness` (яркость 0–100, только для
  устройств с `devices.capabilities.range`).
- `target`: название устройства, нечёткий поиск по списку из `v1.0/user/info`
  (кэш 60 с). Zigbee-выключатель из кабинета там появится под своим именем из Дома.
- Без `QUASAR_IOT_TOKEN` инструмент честно отвечает «умный дом Яндекс не подключён».

Код: `agent-service/src/mcp/yandex-iot.ts` (API-клиент) + `BUILTIN_SMART_HOME`
в `agent-service/src/mcp/builtins.ts`. Токен нигде не логируется.

## Следы стенда (откат 2026-11-13)

### Сценарии (2026-11-17, локальный agent на Mac 192.168.88.23)

`GET https://api.iot.yandex.net/v1.0/user/info` возвращает также `scenarios: [{id,name}]`.
Они сохраняются в общем LKG discovery snapshot (0600, без состояний/токена);
фоновое обновление каждые 2 минуты, свежесть 5 минут, LKG доступен при сбое сети.

Официальный контракт: `POST https://api.iot.yandex.net/v1.0/scenarios/{scenario_id}/actions`,
`Authorization: Bearer …`, без тела. Успех — HTTP 200 и JSON `status: "ok"`,
`request_id` сохраняется в защищённый audit. Это подтверждение приёма запуска,
не гарантия выполнения действий устройствами. Источник:
https://yandex.ru/dev/dialogs/smart-home/doc/ru/concepts/platform-scenario .

`builtin__smart_home` поддерживает `on/off/pause/resume` + `target: "проектор"`:
«Включение проектора», «Выключение проектора», «Пауза проектор», «Продолжить проектор».
`run_scenario` принимает точное имя, например «Чуть-чуть назад проектор».
Однозначная цель device/group приоритетна; при равных кандидатах — сохранённое
уточнение, до выбора нет POST. Действие и предмет сценария должны совпасть.
`list` и `resolve` безопасны: `resolve` с `target: "включи проектор"` или
`"выключи проектор"` ничего не запускает. Сценарии не имеют toggle/readback.
POST не повторяется; при timeout голос сообщает неизвестный результат,
а технические подробности/поздний результат идут в audit/MAX.

Проверка: Node 20, `cd agent-service && npm run build && node --test tests/*.test.mjs`.
В production не запускать сценарии для проверки; только health и read-only resolve.
Перезапускать только `launchctl kickstart -k gui/$(id -u)/com.yaroslav.station-llm-agent`.

Пока шло исследование, ничего боевого не изменено:
- quasar-bridge-fork: добавлен `iot_inject.go` (съём директив + инжект) и хуки
  в `native.go` — **не закоммичено**, исполняемый бинарь на колонках откачен.
- На .48 стоял временный билд моста с дампером и правило маршрутизации
  «свет/лампа → yandex» — откачены (бинарь и config.json вернуты из .bak-iot).
- lite-kit: временное логирование auth-заголовков в `equasar_server.py` —
  откачено из `equasar_server.py.bak-iot`.
