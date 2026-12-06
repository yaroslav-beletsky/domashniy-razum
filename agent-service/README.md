# agent-service

Тонкий OpenAI-совместимый шлюз для station-llm: колонки (через quasar-bridge) ходят сюда как в обычный LLM-эндпоинт, а внутри сервис добавляет системный промпт агента, выбирает модель LiteLLM и исполняет инструменты (MCP).

- Data-plane: порт хоста `4100` → контейнерный `4110` — `POST /v1/chat/completions`, `GET /v1/models`, `GET /health`
- Facade: контейнерный `4100` без публикации — `POST /internal/openclaw/v1/chat/completions` (отдельный bearer Gateway)
- Admin API: loopback `4101`, `/admin/*` — управление агентами, колонками, MCP-серверами (bearer по роли)
- Хранение: SQLite `secrets/agent/agent.db`, секреты — в `secrets/agent/mcp.env` (0600), в БД только имена
- LLM: домашний LiteLLM `http://litellm:4000/v1` (docker-сеть `home`)

## Быстрый старт (Mac mini 192.168.88.207)

```bash
cd /Users/yaroslav/Documents/home/station-llm/agent-service
mkdir -p secrets/agent && chmod 700 secrets/agent

# секреты (0600!). LITELLM_API_KEY — ключ LiteLLM
cat > secrets/agent/mcp.env <<'EOF'
LITELLM_API_KEY=sk-...       # ключ LiteLLM (master key)
AGENT_ADMIN_TOKEN=...        # случайная строка для /admin
EOF
chmod 600 secrets/agent/mcp.env

docker compose up -d --build
curl -s http://127.0.0.1:4100/health
```

## Переменные окружения

### Надёжность списка Яндекс IoT

Сервис прогревает список при запуске и обновляет каждые 2 минуты одним общим
GET (single-flight). Пять минут список считается свежим; затем возвращается
last-known-good без ожидания сети. Предельного срока удаления при сбое нет.
Снимок `secrets/agent/yandex-household.json` (0600, ignored) переживает рестарт:
только имена, ID, комнаты и типы capabilities, без токенов и состояний.
При смене OAuth-владельца снимок не используется.

Старые названия/состав групп могут измениться. Если цель не найдена, сервис
пытается обновить список в оставшемся бюджете; при сбое команда не отправляется.
Локального fallback при подключённом облаке нет. Для `toggle` обязательно читается
свежий GET выбранного устройства; старые состояния кэша не используются.

Ошибка подтверждения (включая speaker/uniproxy unreachable) не означает,
что лампа обесточена или действие не выполнено. Голос сообщает неопределённость;
повторного POST нет. Ограниченный фоновый GET устройства фиксирует текущее
состояние и доступные timestamps в защищённом audit/карточке MAX. Совпадение
состояния, даже прочитанного после команды, само по себе не доказывает причинность:
«сейчас включено, подтверждение команды не получено». Фоновая сверка не продлевает
12-секундный голосовой дедлайн. Технические коды не передаются в голос.

| Переменная | По умолчанию | Назначение |
|---|---|---|
| `LITELLM_BASE_URL` | `http://litellm:4000/v1` | Базовый URL LiteLLM |
| `LITELLM_API_KEY` | — (из mcp.env) | Ключ LiteLLM, ходит в заголовок Authorization |
| `AGENT_ADMIN_TOKEN` | — (из mcp.env) | Bearer для `/admin/*` |
| `MCP_STDIO_ALLOW` | — | Список разрешённых docker-образов для stdio MCP через запятую |
| `PORT` | `4110` | Внутренний порт голосовых маршрутов и `/health` |
| `KEY_PEPPER` / `KEY_PEPPER_FILE` | авто (secrets/agent/.pepper) | Pepper для хеша ключей колонок |

## Выпуск ключа колонки и привязка к агенту

```bash
TOKEN=...   # AGENT_ADMIN_TOKEN

# 1. агент
curl -s -X POST http://127.0.0.1:4101/admin/agents -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{
    "slug": "home",
    "system_prompt": "Ты домашний помощник. Отвечай по делу.",
    "model": "op-gemini-3.8-flash",
    "fallback_model": "op-deepseek-v4.1-flash",
    "tools_enabled": ["*"]
  }'

# 2. станция
curl -s -X POST http://127.0.0.1:4101/admin/stations -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"device": "kitchen-mini"}'

# 3. привязка агента к станции
curl -s -X PUT http://127.0.0.1:4101/admin/stations/1/agent -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"agent_id": 1}'

# 4. ключ — открытый текст возвращается ОДИН раз
curl -s -X POST http://127.0.0.1:4101/admin/stations/1/key -H "Authorization: Bearer $TOKEN"
# {"key":"sk-station-kitchen-mini-<hex>","note":"shown once"}
```

## Переключение колонки

В quasar-bridge меняется только `QUASAR_LLM_BASE_URL` (прошивка не трогается):

```bash
QUASAR_LLM_BASE_URL=http://192.168.88.207:4100/v1
QUASAR_LLM_API_KEY=sk-station-kitchen-mini-<hex>   # ключ из шага 4
# model: "agent:home"
```

Если `model` НЕ начинается с `agent:` — запрос прозрачно уходит в LiteLLM (текущий выбор модели в панели продолжает работать).

## Проверка curl-ом

```bash
KEY=sk-station-kitchen-mini-<hex>
curl -s http://127.0.0.1:4100/v1/chat/completions \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -d '{
    "model": "agent:home",
    "stream": false, "temperature": 0, "max_tokens": 1024,
    "messages": [
      {"role":"system","content":"bridge default"},
      {"role":"user","content":"Который час?"}
    ]}'
```

## Тест агента (SSE)

```bash
curl -sN -X POST http://127.0.0.1:4101/admin/agents/1/test \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"prompt": "Который час?", "voice": false}'
# события: round / tool_call / delta / done{ms_total,rounds,fallback_used,chars}
```

## Чипы в системном промпте

При каждом запросе `agent:<slug>` сервис подставляет в системный промпт агента:

| Чип | Значение |
|---|---|
| `{{time}}` | локальное время на момент запроса, «14:32» (TZ контейнера, `TZ` в docker-compose, по умолчанию Europe/Moscow) |
| `{{date}}` | «суббота, 7 ноября 2026» |
| `{{station_name}}` | имя колонки из `stations.name`; пусто — `stations.device` |
| `{{room}}` | комната из `stations.room` |

Значения фиксируются один раз на запрос: все раунды tool-loop и запасная модель видят один и тот же промпт. Известный чип с пустым значением (например, `{{room}}` у колонки без комнаты, тест без колонки) вырезается с чисткой следов («в комнате .» → «в комнате.»). Неизвестные чипы (`{{user_name}}` и т.п.) остаются как есть.

Имя/комната колонки: `PATCH /admin/stations/:id {"name","room"}` (пустая строка очищает). Панель при подключении колонки к агенту и при переименовании комнаты передаёт их сама.

## Подключение MCP

HTTP (Streamable HTTP) — пример Home Assistant:

```bash
# токен HA кладём в файловый секрет (значение не печатать)
curl -s -X PUT http://127.0.0.1:4101/admin/mcp/1/secrets \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"secrets":[{"name":"HA_TOKEN","value":"длинный-токен-home-assistant"}]}'

# сервер
curl -s -X POST http://127.0.0.1:4101/admin/mcp -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{
    "name": "hass",
    "transport": "http",
    "url": "http://192.168.88.207:8123/api/mcp",
    "secret_refs": ["Authorization"],
    "timeout_ms": 2500
  }'
# далее: PUT /admin/mcp/1/secrets с {"secrets":[{"name":"Authorization","value":"Bearer <HA_TOKEN>"}]}
# инструменты появятся как hass__get_entities и т.п.
```

Замечания:
- Для http/sse значения секретов из `secret_refs`, чьи имена похожи на заголовки (`Authorization`, `X-...`), отправляются HTTP-заголовками.
- Для stdio: `cmd` — JSON `{"image":"...","args":[...]}`, образ обязан быть в `MCP_STDIO_ALLOW`; контейнер запускается как
  `docker run --rm -i --read-only --cap-drop ALL --memory 256m --network home -e <secret>=<value> <image> <args>`.
- Встроенный инструмент без MCP: `builtin__datetime` (время/дата) — включён при `tools_enabled: ["*"]` или явно.
- Пул следит за здоровьем каждые 30 с (`tools/list` в кэш `tools_cache`); circuit breaker: 3 ошибки → пауза 60 с.
- Команды: `POST /admin/mcp/:id/refresh` (перечитать инструменты), `GET /admin/mcp/:id/tools`.

## Ограничения и бюджеты

- Бюджет ответа агента: `budget_ms` (по умолчанию 6000 мс; мост даёт 60 с, запас большой).
- Tool-loop: ≤ `max_rounds` (3), вызовы в раунде параллельно, таймаут вызова `min(2500, остаток−1500)` мс,
  вывод инструмента ≤1500 симв., раунд ≤4000, JSON ужимается (null убраны, массивы до 5 + «…(+N)»),
  последний раунд — без tools, дубликаты `(tool, args)` в сессии отбрасываются.
- Фолбэк: `fallback_model` при ошибке основной модели; при исчерпании бюджета — финальный вызов без tools.
- Голос: к промпту добавляется суффикс «коротко, 2–3 фразы, без markdown»; на выходе режется `thinking`/markdown и ~600 символов.

## Admin API (кратко)

| Метод | Путь | Назначение |
|---|---|---|
| GET/POST | `/admin/agents` | список / создать |
| GET/PATCH/DELETE | `/admin/agents/:id` | читать / править (`If-Match: version`) / удалить |
| POST | `/admin/agents/:id/test` | SSE-прогон: round, tool_call, delta, done (`{prompt, voice?, station_id?}`) |
| GET/POST/PATCH/DELETE | `/admin/mcp` | MCP-серверы |
| POST | `/admin/mcp/:id/refresh` | обновить кэш инструментов |
| GET | `/admin/mcp/:id/tools` | кэшированные инструменты |
| PUT/GET | `/admin/mcp/:id/secrets` | записать секреты / увидеть `{name, set}` |
| GET/POST | `/admin/stations` | список / создать колонку (`{device, name?, room?}`) |
| PATCH | `/admin/stations/:id` | имя/комната/alfred_mode колонки (`{name?, room?, alfred_mode?}`) |
| GET/PUT | `/admin/stations/:id/agent` | агент колонки |
| POST | `/admin/stations/:id/key` | выпустить ключ (открытый текст один раз) |
| DELETE | `/admin/sessions/:station` | сбросить сессию колонки |
| GET | `/admin/audit?limit=` | аудит |

## Alfred: офлайн NLU быстрого пути (opt-in)

Перед tool-loop раннера стоит быстрый путь на локальной модели **alfred-1**
(rubert-tiny2, ONNX int8, ~29 МБ, warm-инференс ~1–2 мс на CPU). Модель и
токенизатор берутся из read-only источника `home-nlu-spec/inference/models`
(в репозиторий не копируются; демо-сервер источника не используется).
Каталог задаётся `ALFRED_MODEL_DIR` (по умолчанию
`~/Documents/home/home-nlu-spec/inference/models`); в docker каталог
монтируется read-only (см. закомментированный блок в `docker-compose.yml`).

Режим — на станцию, `stations.alfred_mode` (`PATCH /admin/stations/:id`),
по умолчанию `off`:

| Режим | Поведение |
|---|---|
| `off` | Быстрый путь выключен, всё идёт в раннер. |
| `shadow` | Решение считается фоном и пишется в audit (`alfred.shadow`); ответ и поведение не меняются. |
| `dry_run` | Fast path отвечает до раннера, но **никогда не отправляет команды дому**: planned-ответы честно помечены «проверка, команда не отправлена». |
| `live` | Ограниченное реальное выполнение (см. ниже): только allowlist станций/устройств, только вкл/выкл одиночного света. |

Быстрый путь работает только для `turn_on`/`turn_off` одного устройства.

### Режим live (ограниченное реальное выполнение)

Opt-in поверх `alfred_mode='live'`: сам по себе режим у станции ничего не
включает — нужен ещё allowlist в env сервиса (`src/alfred/live.ts`).

Жёсткие рамки (без исключений):

- **allowlist станций** (`ALFRED_LIVE_STATIONS`, device-ключи через запятую) и
  **allowlist устройств** (`ALFRED_LIVE_DEVICES`, deviceId через запятую —
  одна лампа «Кухня»). Оба списка пусты по умолчанию → live ни для кого не
  активен. Станция с `alfred_mode='live'` вне allowlist работает как
  `dry_run` (fail-closed); устройство вне allowlist уходит прежнему раннеру.
- Только `turn_on`/`turn_off` одиночного light с подтверждённым deviceId:
  группы (`group:*`), сцены, `set_value` сюда не доходят (отсекает policy и
  дополнительно сам live-исполнитель).
- Условия действия — те же guards policy: комната явная/станционная или
  confirmed binding, свежий достоверный state, не отрицание/вопрос/условие/
  мульти, уверенность выше порога. Unknown/stale state подтверждением не
  считается — no-op «уже включено» от просроченного состояния не возникает.
- **Повторную мутацию не шлём**: single-flight на устройство (даблклик
  схлопывается — второй ждёт первый и отвечает по подтверждённому кэшу),
  после POST — обязательный readback состояния; accepted провайдера
  доказательством не считается. Неподтверждённая мутация блокирует повторную
  на `ALFRED_LIVE_PENDING_TTL_MS` (10 с). Readback не подтвердил / устройство
  offline — честный текст, подтверждение не выдумывается.
- **Readback устойчив к опозданию хаба** (POST 200 + DEVICE_UNREACHABLE, а
  GET ещё 2–10 с показывает старое состояние): серия коротких попыток с
  backoff в общем потолке `ALFRED_LIVE_READBACK_BUDGET_MS` (~2.5 с). POST при
  этом не повторяется никогда — перечитывается только состояние. `lastChangeAt`
  устройства отличает «хаб показывает старое» (ждём дальше) от «устройство
  уже изменилось, но не в целевое» (стоп). Исходы различаются: «команда
  принята, подтверждения нет» → «Не уверен, что включилась/выключилась»
  (unconfirmed), «устройство не отвечает» → «Лампа не отвечает» (unavailable).
- **Режим станции переживает рестарт**: нормализация `stations.alfred_mode`
  при старте (`normalizeAlfredModes`, db.ts) сбрасывает в `off` только мусор
  (NULL/неизвестное значение); действующий режим (в т.ч. `live`) не
  перетирается. Список допустимых режимов — единый источник `ALFRED_MODES`
  (`alfred/types.ts`), общий для миграции и admin-роута. Регрессионный тест —
  `tests/alfred-mode-persistence.test.mjs` («recreate → режим тот же»).
- Всё, что не прошло guards/allowlist, — **прежний раннер без изменений**
  (как у off/shadow).
- **Контекст последней цели**: после разрешённой команды («включи свет на
  кухне») станция запоминает цель (устройство+действие, TTL
  `ALFRED_LIVE_LAST_TARGET_TTL_MS`, ~90 с); «выключи»/«включи» без объекта
  применяются к ней, но только при свежем readback-подтверждённом состоянии.
  Смена комнаты (явная комната в фразе), неоднозначность (уточнение) или
  протухшее/неподтверждённое состояние — сброс, фраза уходит прежнему
  раннеру. Повторной мутации нет: применение идёт через тот же execute с
  no-op по подтверждённому кэшу. Озвучка пути памяти — цель владельца
  коротко («Выключил мох»); комната добавляется в метку только при
  неоднозначности (тот же предмет есть в других комнатах каталога).
- **Отрицание без мутации** («не включай свет») — фиксированные «Не включаю»
  / «Не выключаю» вместо ухода в раннер (где NO_CONTROL звучал бы как сбой).
  Guards policy не ослабляются: мутации здесь нет и не будет.
- Ответы — фиксированные короткие строки без LLM (озвучка — узкое место,
  замеры p50 5.1 с на фразу): «Включаю» / «Выключил» / «Уже горит» /
  «Уже выключена» / «Не уверен, что включилась» / «Не уверен, что
  выключилась» / «Лампа не отвечает» / «В какой комнате?» /
  «Такой лампы нет» / «Не включаю» / «Не выключаю». Без markdown/эмодзи,
  без повтора команды.

Новые env-переменные (все необязательные; существующие лимиты таймаутов не
меняются):

| Переменная | По умолчанию | Назначение |
|---|---|---|
| `ALFRED_LIVE_STATIONS` | пусто | allowlist станций (device-ключи) |
| `ALFRED_LIVE_DEVICES` | пусто | allowlist устройств (deviceId) |
| `ALFRED_LIVE_ACTION_TIMEOUT_MS` | 6500 | таймаут POST действия (замер на живой лампе ~5.2 с; бюджет 12 с = 6.5 POST + 2.5 readback + запас) |
| `ALFRED_LIVE_READBACK_TIMEOUT_MS` | 1800 | потолок одной попытки readback |
| `ALFRED_LIVE_READBACK_BUDGET_MS` | 2500 | общий потолок всех попыток readback после POST |
| `ALFRED_LIVE_READBACK_ATTEMPTS` | 3 | максимум попыток readback в пределах бюджета |
| `ALFRED_LIVE_READBACK_BACKOFF_MS` | 350 | пауза между попытками readback |
| `ALFRED_LIVE_PENDING_TTL_MS` | 10000 | блокировка повторного POST после неподтверждённой мутации |
| `ALFRED_LIVE_LAST_TARGET_TTL_MS` | 90000 | TTL последней цели станции для «выключи»/«включи» без объекта |
| `ALFRED_LIVE_LOCAL_SERIAL` | пусто | adb serial колонки-хаба с форком quasar-bridge; пусто — локальный провайдер выключен, всё по облаку |
| `ALFRED_LIVE_LOCAL_MAP` | пусто | карта `cloudDeviceId=iot_zigbee_<16hex>,…` — какие allowlisted устройства идут локально |
| `ALFRED_LIVE_LOCAL_BUDGET_MS` | 2500 | общий бюджет локальной попытки (push кейса + ожидание `iot_case_result` и `completed=SUCCESS`) |

#### Локальный провайдер (форк quasar-bridge, opt-in)

`src/alfred/live-local.ts`. Для устройства из `ALFRED_LIVE_DEVICES`, у которого
есть запись в `ALFRED_LIVE_LOCAL_MAP` (или сам deviceId вида
`iot_zigbee_<16hex>`), при заданном `ALFRED_LIVE_LOCAL_SERIAL` команда идёт
не в облако, а на колонку-хаб по adb: JSONL-кейс в
`/data/opt/quasar-bridge/iot.cases` → форк шлёт станции Push-директиву
`on_off_directive` → maind исполняет ZCL локально. Формат кейса и пейлоадов —
по `station-setup/quasar-bridge-fork/src/internal/bridge/iot_inject.go` и
`docs/glagol-protocol.md`. Исходы: `completed=SUCCESS` в maind.log →
`executed` (это подтверждение исполнения, облачный readback не нужен);
sent без SUCCESS за бюджет → честный `unconfirmed` (облаком не дублируем);
`bad_directive`/молчание моста/отказ adb → ровно один облачный заход,
второго локального POST не бывает. adb-отказы (`No route to host`,
`error: closed`) ретраятся один раз на уровне транспорта (`adb connect` +
та же команда), сама директива не пере-собирается. Локального чтения
состояния в логах нет — readback/probe остаются облачными. Без
`ALFRED_LIVE_LOCAL_SERIAL` или без записи в карте поведение не меняется
(облачный путь по умолчанию). В audit `alfred.live` добавлены `via`
(local|cloud) и `localReason` (причина fallback).

**Включение на стенде .207 (без секретов в git).** Один раз:

```bash
# в secrets/agent/mcp.env (вне git) добавить, подставив реальные id:
# ALFRED_LIVE_STATIONS=<device-ключ станции>
# ALFRED_LIVE_DEVICES=<deviceId лампы «Кухня» из кэша household>
docker compose up -d --build
# затем станции выставить режим:
curl -X PATCH $AGENT/admin/stations/<id> -H "Authorization: Bearer $ADMIN_KEY" \
  -H 'Content-Type: application/json' -d '{"alfred_mode":"live"}'
```

Выключение: `alfred_mode` → `dry_run` (или убрать станцию из
`ALFRED_LIVE_STATIONS`). Audit исходов: событие `alfred.live`
(`dev` — sha256 deviceId, 12 hex; action, outcome, ms; сырой id не пишется)
+ обычное `alfred.decision`.

В панели режим виден бейджем «Alfred: …» на карточке и странице колонки;
для live — дополнительное предупреждение о риске (только чтение конфига,
управление режимом остаётся в agent-service).

**Fail-closed dry_run.** Любой passthrough (отрицание, низкая уверенность,
составная команда, недоступный каталог, ответ на уточнение раннера) уходит в
tool-loop с `mutations: 'block'`: инструменты, классифицированные как
мутирующие (`isMutation` — smart_home кроме list/resolve, home кроме
list/state/status/get, station_volume/led/bluetooth/mic, announce и любые
неизвестные MCP — консервативный контракт), **не исполняются**: модель
получает stub «Режим проверки: команда дому не отправлена», вызов пишется в
audit (`agent.mutation_blocked`), ответ без control evidence маскируется
«Режим проверки: команды дому не отправляются.». Read-only инструменты
(list/resolve, datetime, station_status) работают. Реальная команда дому
через fallback в dry_run невозможна; off/shadow не затронуты. Доказательство —
route-level тесты `tests/alfred-dry-run-safety.test.mjs` со spy на
мутирующие инструменты (0 вызовов) и счётчиком сети мимо LLM (0 обращений).

Правила policy (`src/alfred/policy.ts`):

- явная комната в команде приоритетнее доверенной привязки станции
  (`stations.room`); иначе — комната станции; цель однозначна — не спрашиваем;
- неоднозначность или отсутствие привязки — уточнение («Где включить свет:
  Кухня и Гостиная?»), ожидание ответа с TTL 90 с на станцию
  (`ALFRED_CLARIFY_TTL_MS`), просроченное/чужое ожидание не наследуется;
- подтверждённое **свежее** состояние совпадает с командой → no-op
  «уже включено/выключено» (`ALFRED_STATE_TTL_MS`, по умолчанию 5 мин);
  устаревшее или неизвестное состояние подтверждением не считается
  (в проде state-провайдер всегда «неизвестно»: кэш household состояния
  не хранит, поэтому no-op сейчас возможен только в тестах);
- отрицания («не выключай»), вопросы, условия («если», «когда»),
  multi-action, несколько устройств в одном действии и уверенность модели
  ниже `ALFRED_MIN_CONFIDENCE` (0.85) — passthrough в обычный tool-loop,
  мутации не планируются;
- каталог устройств — кэш household Яндекса (read-only, без новых обращений
  к облаку); недоступен — passthrough.

### Подтверждённые привязки владельца (confirmed bindings)

Случай: устройство физически «на кухне», но в каталоге Яндекса числится за
другой комнатой (лампа «Кухня» висит в «Гостиной»). Комнату устройства в
Яндексе менять не нужно, модель на id не обучается: resolver поддерживает
**точечные правила**, подтверждённые владельцем. Правило срабатывает только
при строгом совпадении канонического типа устройства из фразы (сейчас —
только `light` → «свет») и явной комнаты фразы с логической комнатой правила.
Глобальной догадки по имени нет; комната станции правило не активирует.

- выключено по умолчанию: без `ALFRED_CONFIRMED_BINDINGS_FILE` правил нет;
- конфликт с реальными кандидатами логической комнаты, цель-группа, цель без
  питания, удалённая из каталога цель → уточнение без действия;
- no-op по состоянию — по тем же правилам свежести, что и обычный матч
  (просроченное/неизвестное состояние подтверждением не считается);
- применение видно в audit (`alfred.decision`, поле `via: confirmed_binding`).

Формат файла (JSON-массив, валидация строгая):

```json
[{ "type": "light", "room": "кухня", "deviceId": "<id устройства из каталога>" }]
```

**Включение только на стенде .207, без секретов в git.** Файл с реальным
`deviceId` — не в репозитории, а на самом стенде в `secrets/agent/` (каталог
в `.gitignore`, монтируется в контейнер):

```bash
# на .207, в ~/Documents/home/station-llm/agent-service
# deviceId — из снимка кэша household (secrets/agent/yandex-household.json)
cat > secrets/agent/alfred-bindings.json <<'EOF'
[{ "type": "light", "room": "кухня", "deviceId": "<deviceId лампы «Кухня»>" }]
EOF
chmod 600 secrets/agent/alfred-bindings.json

# путь — в secrets/agent/mcp.env (тоже вне git), переменная одна:
# ALFRED_CONFIRMED_BINDINGS_FILE=/app/secrets/agent/alfred-bindings.json
docker compose up -d --build   # переменная подхватится из mcp.env
```

Проверка: станция в `dry_run`, фраза «выключи свет на кухне» → ответ с
фактической комнатой лампы, в audit `alfred.decision` — `via:
confirmed_binding`. Правку файла не нужно ждать рестарта — чтение
переисполняется по mtime. В git коммитятся только код, `.env.example` и этот
раздел — без реальных id.

Тесты: `tests/alfred-policy.test.mjs` (синтетический каталог, все правила),
`tests/alfred-service.test.mjs` (режимы, TTL, HTTP-роут до раннера),
`tests/alfred-dry-run-safety.test.mjs` (fail-closed dry_run, spy на мутации),
`tests/alfred-live.test.mjs` (live: guard-ветки, allowlist станций/устройств,
даблклик без повторной мутации, таймаут устройства, «уже включено», возврат
в off, fail-closed станции вне allowlist, формат фиксированных строк и
HTTP-роут до раннера),
`tests/alfred-confirmed-bindings.test.mjs` (привязки: реальная NLU-фраза
«выключи свет на кухне» с синтетическим id, конфликт/группа/удалённая цель/
невалидный тип → уточнение, off по умолчанию, audit `via`),
`tests/alfred-golden.test.mjs` (русский golden-набор на реальной модели:
точность и cold/warm latency, отдельно от policy; пропускается, если модель
недоступна). Последний прогон: action 100% (23/23), slots 100% (32/32),
cold 2 мс, warm 1.2 мс.

Замеры latency (golden): **cold** — первый `predict()` после загрузки модели
(сам init ONNX-сессии ~150–300 мс замеряется отдельно и в cold не входит);
**warm** — среднее 30 последовательных `predict()` по golden-фразам. Хост
замеров: MacBook (Apple M3 Max, arm64), macOS 27.2.1, Node v20.19.5,
onnxruntime-node 1.31.1, модель int8 29 МБ, CPU-инференс. На Mac mini
(прод-хост) цифры будут иными — перед включением режимов замерить там.

## Адресный тестовый dry_run маршрут (opt-in, off по умолчанию)

Узкий маршрут для одной привязки «станция + агент» (по умолчанию `agent:home`):
после штатной auth станции и проверки привязки запрос уходит **не в раннер и не
в Alfred fast path этого процесса**, а в изолированный HTTP dry_run обработчик
на этом же хосте — отдельный контейнер `deploy/alfred-local-test`
(`127.0.0.1:4191`, своя БД, fixture-каталог, без IoT/HA/MAX). Прочие станции,
прочие модели и прочие агенты маршрут не затрагивает.

Свойства (`src/dryrun-route.ts`, конфиг `DRYRUN_ROUTE_*`):

- **off по умолчанию**: без `DRYRUN_ROUTE_ENABLED=1` маршрута не существует;
- **фиксированный upstream** из конфига, не из запроса; допустим только `https`
  или loopback `http` (127.0.0.1/localhost/::1) — TLS/защищённый туннель,
  иначе сервис не стартует (fail-closed boot-assert);
- **тестовый ключ** upstream — `DRYRUN_ROUTE_KEY` из env или файла секретов
  (`secrets/agent/mcp.env`, 0600, вне git); в audit/логи не пишется;
- **таймаут** `DRYRUN_ROUTE_TIMEOUT_MS` (по умолчанию 2500 мс);
- **никакого рабочего fallback**: ошибка/таймаут/пустой ответ upstream → 200 с
  фиксированной нейтральной фразой «Тестовый маршрут временно недоступен.»,
  раннер/LLM/инструменты не вызываются (audit `dryrun_route.error`);
- ответ старому voice-клиенту в обоих форматах: stream (SSE + `[DONE]`) и
  nonstream; trace — audit `dryrun_route.ok` / `dryrun_route.error`.

## Marker-only режим (opt-in, off по умолчанию)

Отдельный от dry_run маршрута режим для проверки доставки голосовой фразы:
**не перехватывает станцию**. Перехватывается РОВНО одна точная нормализованная
фраза (`MARKER_PHRASE`, уникальная, безобидная, **без команды/устройства/сцены**,
например «проверочный мармелад семь») — только для authenticated привязки
`MARKER_STATION` + `MARKER_AGENT` после штатной auth. Совпадение **реально
передаётся** на фиксированный upstream (`MARKER_UPSTREAM`, https или loopback
http — TLS/защищённый туннель, иначе сервис не стартует): upstream пишет trace
у себя и возвращает ответ — ответ НЕ сочиняется на входе. На входе — audit
`marker.ok` / `marker.error`.

ВСЕ несовпадения — любая другая фраза той же станции, другая станция (Детская),
другая модель — остаются на прежнем пути без изменений (Alfred → раннер →
прокси, как до включения). При сбое upstream (HTTP-ошибка/таймаут
`MARKER_TIMEOUT_MS`/пустой ответ) только маркер получает фиксированную
нейтральную ошибку «Проверочный маршрут временно недоступен.» — раннер/LLM/
инструменты не вызываются, мутаций нет. Ключ upstream — `MARKER_KEY` из env
или файла секретов (вне git, в audit/логи не пишется). Ответ старому
voice-клиенту: stream (SSE + `[DONE]`) и nonstream.

**Что маркер доказывает и чего нет.** Только доставку фразы по цепочке
колонка → мост → вход → сервис → upstream и обратно (trace на upstream).
Не распознавание команды и не безопасность команд: server-side guard не
защищает от произвольной команды, которую мост отправил мимо сервера (напрямую
в Яндекс) — такие запросы сервер не видит вовсе. Поэтому произносить только
безобидную маркерную фразу, реальные команды дому не проверять.

Тесты: `tests/dryrun-route.test.mjs` (маршрут: auth, ошибка/таймаут/пустой
ответ → нейтральная фраза без fallback, 0 инструментов/LLM/сети мимо upstream,
изоляция Детской и чужих агентов, ключ из файла секретов, TLS boot-assert),
`tests/marker.test.mjs` (маркер: точная фраза → ответ ОТ upstream, обычный
текст Кабинета и Детская на прежнем пути, сбой/таймаут → нейтральная ошибка
только маркеру, ключ из файла секретов, TLS boot-assert),
`tests/dryrun-route-off.test.mjs` (оба режима off по умолчанию).

## Структура

```
src/
  index.ts            # entry: express, graceful shutdown
  config.ts secrets.ts db.ts auth.ts
  dryrun-route.ts     # адресный тестовый dry_run маршрут + общие upstream helpers (opt-in)
  marker.ts           # marker-only режим: точная фраза → реальная передача на upstream (opt-in)
  alfred/             # быстрый NLU-путь: engine (ONNX), policy, catalog, service
  llm/litellm.ts      # OpenAI-совместимый клиент (stream/non-stream)
  loop/runner.ts      # tool-loop, бюджеты, дедуп, фолбэк
  loop/voice.ts       # голосовой суффикс и чистка ответа
  mcp/pool.ts         # соединения, health 30с, circuit breaker
  mcp/registry.ts     # агент → список инструментов
  mcp/tools.ts        # компрессия вывода, хедеры/_env из секретов, stdio allowlist
  routes/data.ts      # /v1/* — мост
  routes/admin.ts     # /admin/* — управление
```
# Home Assistant executor (opt-in, no deployment required)

Без env `HOME_PROVIDER=off`: прежний local → cloud путь не меняется, HA не
подключается. HA сейчас пустой — это штатно: обнаружение не назначает провайдера.

Для принятой комнаты заполнить `src/home/mapping.ts` (`HOME_DEVICES`): ключ —
существующий Alfred device ID, значение — `{ entity_id: "light.kitchen",
active_provider: "ha" }`. Alfred ID не менять. По умолчанию таблица пустая.
Затем настроить окружение:

```dotenv
HOME_PROVIDER=ha
HOME_HA_URL=http://192.168.88.116:8123
HOME_HA_TOKEN_FILE=/run/secrets/home-ha-token
HOME_HA_BUDGET_MS=4000
HOME_HA_ALLOW={"domains":["light"],"services":["light.turn_on","light.turn_off"],"entities":["light.kitchen"]}
HOME_OPS_DIR=~/.local/state/station-llm/home-ops
```

Токен — только содержимое файла (права 0600), не переменная с самим токеном,
не код и не лог. При контейнерном запуске файл нужно смонтировать отдельно.
Текущий проверяемый контракт — только on/off без дополнительных data; wildcard,
area/device targets, toggle, сцены и неизвестные данные запрещены.

Приоритет кандидатов **local → ha → cloud**, но владелец устройства ровно один:
`active_provider: ha` исключает local и cloud, включая probe. При отказе HA,
allowlist, неизвестной сущности или таймауте автоматического облачного fallback
нет. Уже отправленный `call_service` никогда не повторяется: только свежее
`state_changed` нужного `entity_id` с целевым состоянием подтверждает `executed`.
Ответ HA на вызов сам по себе не подтверждение; таймаут после отправки —
`unconfirmed`, до отправки — `unavailable`; совпавший baseline — `no_op`.
Указанный `operation_id` передавать неизменным при повторе запроса.
После `unconfirmed` та же цель/сервис также блокируются на 15 секунд даже с
новым opId; противоположное действие считается новым намерением.

Один долгоживущий WS `/api/websocket`, auth из файла, backoff переподключения.
HA `subscribe_events` не поддерживает entity-фильтр: подписка на `state_changed`
фильтруется точным allowlist на входе; чужие сущности игнорируются. Baseline
читается через WS `get_states`; REST используется только для discovery и
read-only fallback при недоступном WS, никогда для мутаций.

`home/ops.ts`: single-flight по сущности, дедуп opId (включая незавершённый
результат), конфликт opId отклоняется, последние 100 audit-записей в памяти и
структурный лог без токена/data. Дедуп живёт в durable JSONL-журнале
(`HOME_OPS_DIR`, по умолчанию `~/.local/state/station-llm/home-ops`, каталог
0700): строка `started` фиксируется с fsync до вызова сервиса, итоговая —
после. Повтор opId после перезапуска по записи без итога отвечает
`unconfirmed` и держит сущность 15 с; по записи с итогом возвращает прежний
результат без обращения к HA. При 5 МБ журнал прокручивается (одна прокрутка
`ops.jsonl.1`) и вытесняет самые старые записи — лимита на количество операций
нет. Битая последняя строка обрезается на старте. Сбой записи `started`
отклоняет операцию: мутация без durable-записи запрещена.

Проверка: `npm run typecheck && npm test`; отдельно:
`npm run build && node --import ./tests/bootstrap.mjs --test tests/home-*.test.mjs`.
