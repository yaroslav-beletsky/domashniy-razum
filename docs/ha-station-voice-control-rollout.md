# Развёртывание и откат: «Смена голоса: Не поддерживается»

Порядок для контракта [ha-station-voice-control.md](ha-station-voice-control.md): реестр панели, образы панели и
ha-bridge на Mac mini, интеграция `station_llm` 0.3.3 на Фрегате. **Ничего не выложено**: контейнеры не
пересоздавались, флаг в прод-реестре не ставился, на Фрегате стоит 0.3.2. Выкладка — только по команде;
панель и ha-bridge пересоздаются в одном окне с установкой 0.3.3 и одним рестартом Core.

## 1. Что выкладывается

| Что | Значение |
| --- | --- |
| Реестр панели (mini) | Запись `192.168.88.27:5555` «Гостинная» получает `voice_control: "unsupported"`, `reason: "bridge_has_no_voice_control"`. В файле адрес — `host:port`; `192.168.88.27-5555` через тире — это id той же станции в маршрутах панели. |
| Образ моста | `station-llm-ha-bridge:voice-unsupported-20261206` — `sha256:05d440d9d864a79ec3a1fe51bad4e67c11cc0aa0b1bc9bfc571476d1d5c5c782` |
| Образ панели | `station-llm-panel:voice-unsupported-20261206` — `sha256:5a318ea19e552e0cdc2aeb79ff06f329189a59e77671096d318e73d4b0e4e29f` |
| Интеграция | [station_llm-0.3.3.zip](../candidates/station-llm-0.3.1/out/station_llm-0.3.3.zip), SHA-256 `2c116e61602e1ecaf0729aaf1289ae921f195d2153db280acafde5ed53244cb4`, 23 файла |

Прежние образы для отката (остаются на mini): `station-llm-ha-bridge:before-admin-split-20261206` (`ecba976e5191`),
`station-llm-panel:admin-split-20261206` (`7fb25c1a11dd`).

Сверх самой правки в образах едет то, чем дерево репозитория уже отличалось от работающих образов:

- мост, `src/config.mjs`: адрес агента по умолчанию `:4100` → `:4101`. В контейнере задан `AGENT_BASE_URL=http://agent:4101`, умолчание не действует;
- панель: поле `packageManager` в `package.json` и умолчание `AGENT_SERVICE_URL` в `lib/config.ts`. В контейнере задан `AGENT_SERVICE_URL=http://station-llm-agent-prod:4101`, умолчание не действует.

Остальное совпадает с работающими образами: у моста из `src/` отличаются только `app.mjs`, `panel-voice.mjs` и названный `config.mjs`;
у панели вне `.next` и `node_modules` — только `package.json`, набор pnpm-пакетов тот же (33). Сервис `agent` не меняется.

## 2. Подготовлено на Mac mini

Каталог `~/Documents/docker/station-llm-prod/rollback/voice-unsupported-build.sOx08S/`:

| Файл | Зачем |
| --- | --- |
| `panel/`, `ha-bridge/`, `build.log` | Исходники, из которых собраны образы; побайтно равны дереву, на котором прошли тесты. |
| `rollout/voice-unsupported.compose.yml` | Overlay: образы `panel` и `ha-bridge`. Накладывается последним. |
| `rollout/compose.sh` | Набор файлов `admin-split-preflight.dGIfLC/live/compose.sh` + overlay, проект `station-llm-prod`. |
| `rollout/set-voice-control-flag.sh` | Поставить или снять флаг под тем же замком, что берёт панель (`mkdir panel-stations.json.lock`); файл переписывается атомарно, рядом остаётся копия `.bak-voice-control-<время>`. |
| `rollout/compare-compose.py` | Читающая проверка: модель compose против работающих контейнеров. Значения переменных не печатает. |
| `rollout/check-voice-10.sh` | Голос станции 10 тем же путём, что ходит мост (из контейнера моста, через сокет панели). **До выкладки не запускать**: прежняя панель пойдёт за голосом на колонку. |

Образы собраны там же (Colima, arm64), сборка — из дерева репозитория, не из устаревшего `ha-bridge/` на mini.
Резервная копия файлов `rollout/` — в репозитории: `tools/voice-control-rollout/`.

## 3. Порядок выкладки

Порядок шагов 2–4 не критичен (среднее состояние безопасно, §5 контракта), ниже — рекомендуемый: флаг → образы → интеграция.

### Шаг 0. Предусловия (mini)

```sh
ssh mac-mini
export PATH=/opt/homebrew/bin:$PATH
S=~/Documents/docker/station-llm-prod/rollback/voice-unsupported-build.sOx08S
docker image inspect --format '{{.Id}}' station-llm-ha-bridge:voice-unsupported-20261206 station-llm-panel:voice-unsupported-20261206
# sha256:05d440d9… и sha256:5a318ea1… — как в разделе 1
docker ps --format '{{.Names}} | {{.Image}} | {{.Status}}' | grep station-llm   # все Up
cd "$S/rollout" && python3 compare-compose.py \
  ~/Documents/docker/station-llm-prod/rollback/admin-split-preflight.dGIfLC/live/compose.sh ./compose.sh
# ИТОГ: OK — модель с overlay отличается от работающих контейнеров только образом
```

Если проверка показала расхождение — остановиться: с тех пор compose-файлы менялись, и пересоздание привезло бы лишнее.

### Шаг 1. Фрегат: staging 0.3.3 (без рестарта, ничего не меняет)

С MacBook:

```sh
cd ~/Documents/home/station-llm/candidates/station-llm-0.3.1/out
ssh -T ha 'mkdir -p /config/rollback/stage-0.3.3'
scp station_llm-0.3.3.zip FILES.sha256 ha:/config/rollback/stage-0.3.3/
```

На Фрегате (`sha256sum` там BusyBox: флаг `-s`, не `--quiet`):

```sh
ssh -T ha
cd /config/rollback/stage-0.3.3
echo "2c116e61602e1ecaf0729aaf1289ae921f195d2153db280acafde5ed53244cb4  station_llm-0.3.3.zip" | sha256sum -c
mkdir unpacked && unzip -q station_llm-0.3.3.zip -d unpacked
(cd unpacked && sha256sum -c -s ../FILES.sha256 && echo "0.3.3: 23 файла целы")   # FILES.sha256 в stage-0.3.3/, в unpacked его нет
(cd /config/custom_components && sha256sum -c -s /config/rollback/stage-0.3.2/FILES.sha256 && echo "0.3.2 на месте, локальных правок нет")
```

Вторая проверка 2026-12-06 проходила. Если не проходит — остановиться: не затирать неизвестные изменения.

### Шаг 2. mini: флаг в реестре

```sh
cd "$S/rollout"
./set-voice-control-flag.sh 192.168.88.27:5555 set
# set 192.168.88.27:5555 {'voice_control': 'unsupported', 'reason': 'bridge_has_no_voice_control'}
```

Видимого изменения нет, пока работает прежняя панель: поля она не знает, а собственные записи (override голоса, снимок
состояния) его сохраняют. Перезапуска не требует — панель читает файл реестра при каждом обращении.

### Шаг 3. mini: пересоздание моста и панели

Порядок как в `rollback-admin-clients.sh`: сначала мост, затем панель. Только эти два сервиса, образы локальные.

```sh
cd "$S/rollout"
./compose.sh config --images   # panel и ha-bridge — voice-unsupported-20261206, agent — facade-private-20261206
./compose.sh up -d --no-deps --pull never ha-bridge
./compose.sh up -d --no-deps --pull never panel
docker ps --format '{{.Names}} | {{.Image}} | {{.Status}}' | grep station-llm
docker logs --tail 40 station-llm-ha-bridge; docker logs --tail 40 station-llm-panel-prod-new
./check-voice-10.sh
```

Ожидание: оба контейнера на тегах `voice-unsupported-20261206`, `agent` не тронут, а `check-voice-10.sh` отвечает

```
{"status":200,"body":"{\"ok\":true,\"voice_control\":\"unsupported\",\"reason\":\"bridge_has_no_voice_control\"}"}
```

Это документ возможности без обращения к колонке. Для сравнения `./check-voice-10.sh 192.168.88.48-5555` (Кабинет) возвращает
обычный документ голоса — тот же запрос, который интеграция делает при каждом опросе.

Если контейнер не поднялся — вернуть образ по разделу «Откат» (шаг Б); флаг можно не снимать. До установки 0.3.3 интеграция
0.3.2 показывает «Голос станции» Гостиной как «Недоступен»: документ возможности она не понимает и тихо отбрасывает.
Это ожидаемо и уходит на шаге 4.

### Шаг 4. Фрегат: установка 0.3.3 и один рестарт Core

```sh
ssh -T ha
set -eu
ts=$(date +%Y%m%dT%H%M%S)
(cd /config/rollback/stage-0.3.3/unpacked && sha256sum -c -s ../FILES.sha256)   # FILES.sha256 на уровень выше
(cd /config/custom_components && sha256sum -c -s /config/rollback/stage-0.3.2/FILES.sha256)   # снятый 0.3.2 без локальных правок
mv /config/custom_components/station_llm "/config/rollback/station_llm-0.3.2-installed-$ts"
mv /config/rollback/stage-0.3.3/unpacked/station_llm /config/custom_components/station_llm
(cd /config/custom_components && sha256sum -c -s /config/rollback/stage-0.3.3/FILES.sha256 && echo "установлен 0.3.3: 23 файла")
cat > /config/rollback/ROLLBACK-station_llm-0.3.3.txt <<EOF
Откат station_llm 0.3.3 -> 0.3.2 (Фрегат, HA Core 2026.11.3)

Установлено $(date '+%Y-%m-%d %H:%M:%S %Z') из station_llm-0.3.3.zip
  sha256 2c116e61602e1ecaf0729aaf1289ae921f195d2153db280acafde5ed53244cb4 (23 файла; FILES.sha256 и ZIP в stage-0.3.3/)
  0.3.3: станции, которой панель заявила voice_control: "unsupported", вместо «Голос станции» показывается
  диагностическое «Смена голоса» = «Не поддерживается». Контракт — docs/ha-station-voice-control.md.
  Гостинная (станция 10): флаг стоит в реестре панели на Mac mini, образы панели и моста — voice-unsupported-20261206.

Точная копия снятого каталога 0.3.2 (с __pycache__):
  /config/rollback/station_llm-0.3.2-installed-$ts

Откат (один перезапуск Core):
  mv /config/custom_components/station_llm "/config/rollback/station_llm-0.3.3-removed-\$(date +%Y%m%dT%H%M%S)"
  mv /config/rollback/station_llm-0.3.2-installed-$ts /config/custom_components/station_llm
  ha core restart
БД не откатывать. «Голос станции» Гостиной после отката создаётся заново (тот же unique_id, entity_id присваивается заново).
Датчик «Смена голоса» останется в реестре недоступным — удалить вручную.
EOF
ha core restart
```

Каталог меняется целиком через `mv`: reload записи не обновляет Python на диске, копии рядом быть не должно.

### Шаг 5. Проверка

Фрегат, после подъёма Core (около минуты):

```sh
ssh -T ha
python3 - <<'PY'
import json
print("версия:", json.load(open("/config/custom_components/station_llm/manifest.json"))["version"])
ents = json.load(open("/config/.storage/core.entity_registry"))["data"]["entities"]
for uid in ("station-llm:10:voice_select", "station-llm:10:voice_control", "station-llm:10:voice",
            "station-llm:1:voice_select", "station-llm:2:voice_select"):
    hit = [e["entity_id"] for e in ents if e.get("unique_id") == uid]
    print(f"{uid:28} -> {hit or 'нет в реестре'}")
PY
```

Ожидание: версия `0.3.3`; `station-llm:10:voice_select` — «нет в реестре»; `station-llm:10:voice_control` — новый
`sensor.…` (ориентировочно `sensor.gostinaia_gostinnaia_smena_golosa`); `station-llm:10:voice` — прежний
`sensor.gostinaia_gostinnaia_golos` без изменений; у Кабинета (1) и Детской (2) выбор на месте.

## 4. Что проверить на Гостиной и Кабинете

| Где | Гостинная (станция 10) | Кабинет (станция 1) |
| --- | --- | --- |
| HA, страница устройства | «Смена голоса» — «Не поддерживается», атрибут `reason: bridge_has_no_voice_control`. «Голос станции» отсутствует. Остальные сущности («Связь», модели, журнал) — как раньше: связь и возможность независимы. | «Голос станции» на месте, значение прежнее (до выкладки — наследование), атрибут `effective_voice` есть. |
| HA, смена голоса | Селекта нет — менять нечего. | Выбор через HA срабатывает, значение меняется; вернуть прежнее. |
| Панель, страница станции | Вместо выбора голоса: «Смена голоса на этой колонке не поддерживается». | Выбор голоса как раньше; текущий голос прежний, смена срабатывает; вернуть прежнее. |
| Панель, журнал ADB | Записей `tts.override` для `192.168.88.27` нет. | Обращения к колонке как раньше. |
| Панель, мастер моста, шаг «голос моста» (если запускается) | Строка «смена голоса на этой колонке не поддерживается — tts.override не трогаю», шаг не падает. | Как раньше. |

Детская (2) ведёт себя как Кабинет. До выкладки «Голос станции» Гостиной уже стоял «Недоступен»; пользовательских
настроек у него не было (имя, значок, псевдонимы, метки пустые), ссылок в автомациях, скриптах и дашбордах нет —
снятие сущности ничего не рвёт.

## 5. Откат

Каждый шаг обратим сам по себе; полный откат — в обратном порядке, с одним рестартом Core.

| Симптом | Что вернуть | Результат |
| --- | --- | --- |
| Достаточно вернуть выбор голоса у Гостиной | Шаг В: снять флаг | 0.3.3 сам снимает «Смену голоса» и возвращает «Голос станции» на то же устройство. Рестартов нет. |
| Новая интеграция мешает | Шаг А: 0.3.2 на Фрегате | «Новые + 0.3.2»: выбор Гостиной «Недоступен», запись из HA даёт общую ошибку, к колонке по adb обращений нет. |
| Панель или мост мешают | Шаг Б: прежние образы | Прежние панель и мост флаг не знают: как до выкладки. |
| Всё | Шаг А, затем Б, затем В | Состояние до выкладки. |

**Шаг А — Фрегат, 0.3.2, один рестарт Core:**

```sh
ssh -T ha
mv /config/custom_components/station_llm "/config/rollback/station_llm-0.3.3-removed-$(date +%Y%m%dT%H%M%S)"
mv /config/rollback/station_llm-0.3.2-installed-<ts> /config/custom_components/station_llm   # <ts> — из ROLLBACK-station_llm-0.3.3.txt
(cd /config/custom_components && sha256sum -c -s /config/rollback/stage-0.3.2/FILES.sha256 && echo "0.3.2 на месте")
ha core restart
```

Точной копии нет — взять свёренную из ZIP: распаковать `stage-0.3.2/station_llm-0.3.2.zip` вне `custom_components`
и сверить с `FILES.sha256`. БД не трогать.

**Шаг Б — mini, прежние образы** (набор файлов без overlay):

```sh
cd ~/Documents/docker/station-llm-prod/rollback/admin-split-preflight.dGIfLC
./live/compose.sh up -d --no-deps --pull never ha-bridge
./live/compose.sh up -d --no-deps --pull never panel
```

**Шаг В — mini, снять флаг:**

```sh
cd "$S/rollout" && ./set-voice-control-flag.sh 192.168.88.27:5555 unset
```

После полного отката: «Голос станции» Гостиной создаётся заново (unique_id тот же, entity_id присваивается заново — по имени
устройства будет скорее всего прежним), «Смена голоса» остаётся в реестре недоступной — удалить вручную.

## 6. Что проверено без выкладки

- Панель: `node --test tests/*.test.mjs` — 57 из 57, `npx tsc --noEmit` чист, eslint — 0 ошибок (7 прежних предупреждений
  в `agent-page.tsx`). Контракт закрывает `tests/voice-control-unsupported.test.mjs` (11 тестов), в том числе порядок
  отказов `404 → 403 → 409`, Кабинет и Детская без изменений, снятие флага, переезд колонки в мастере.
- Мост: 42 из 42 (устаревший `turn-stream-card.test.mjs` унесён туда же, где `test_turn_stream.py`, —
  `backup/custom_components-tests-repo-20261206T031924/`).
- Интеграция: `custom_components` — 41 из 41.
- Образы: собраны из дерева, побайтно равного протестированному; в образе панели на месте код маршрута, мастера и страницы.
- `compare-compose.py`: «ИТОГ: OK» (2026-12-06) — окружение, порты, тома, сети, entrypoint и команды совпадают
  с работающими контейнерами, отличается только образ.
- `set-voice-control-flag.sh`: прогнан на копии прод-реестра — `set` добавляет два поля нужной записи, `unset`
  возвращает файл байт в байт; чужой адрес или действие — отказ без записи. Прод-реестр не тронут.

## 7. Итог выкладки 2026-12-06

Шаги 2–5 выполнены, откат не потребовался. Времена МСК.

| Шаг | Время | Что на месте |
| --- | --- | --- |
| 2 | 10:59:00 | Реестр панели: `192.168.88.27:5555` → `voice_control: "unsupported"`, `reason: "bridge_has_no_voice_control"`; остальные записи не изменены |
| 3 | 11:00:28 мост, 11:00:52 панель | `station-llm-ha-bridge:voice-unsupported-20261206` (`05d440d9…`), `station-llm-panel:voice-unsupported-20261206` (`5a318ea1…`); `agent` не пересоздавался |
| 4 | 11:07:07 | `/config/custom_components/station_llm` = 0.3.3, 23 файла сверены с `FILES.sha256`; ZIP в `/config/rollback/stage-0.3.3/` — SHA-256 `2c116e61…` |
| 4 | 11:07:22 → 11:13:12 | Один `ha core restart`: сущности `station_llm` восстановлены в 11:08:23–24, Core RUNNING ≈11:13:08 |

Версии на Фрегате: Core 2026.11.3, интеграция 0.3.3. Относительно 0.3.2 изменились ровно десять файлов
(`README.md`, `bridge.py`, `entity.py`, `manifest.json`, `model.py`, `select.py`, `sensor.py`, `strings.json`,
`translations/en.json`, `translations/ru.json`); снятая 0.3.2 — `/config/rollback/station_llm-0.3.2-installed-20261206T110707`.

Рестарт занял 5 мин 50 с вместо ожидаемой минуты: `lixiang_auto` не успела настроиться («Setup timed out for
stage 2») и осталась в `setup_error`, её 169 сущностей недоступны. Это автомобильная интеграция, к станциям
отношения не имеет; её не трогал.

### Приёмка

1. **Гостиная (10).** Селект снят; `station-llm:10:voice_control` = `unsupported` («Не поддерживается»), `reason: bridge_has_no_voice_control`.
   Два окна пассивного наблюдателя за процессами в контейнере панели (11:03:25–11:05:53 и 11:25:54–11:28:24) и
   контрольная серия 11:30:23–11:32:53: adb-клиентов к `192.168.88.27` нет; положительный контроль — клиенты к `.48` и `.79` есть.
2. **Кабинет (1) и Детская (2).** По 20 вариантов, есть `inherit`, `default`, `oksana`. Запись того же значения
   (`inherit` / `default`) → 200, перечитывание то же: `shitova` / `default`.
3. **«Последняя активность».** Гостиная `unavailable` → `2026-12-06T08:01:37Z`, Кабинет `unknown` → `2026-12-05T23:55:38Z`.
   Детская осталась `unknown`: у моста `last_activity: null`, данных у источника нет — не регресс.
4. **«Время ожидания ответа».** ×3 = 12 (8–24, шаг 1), кнопки сброса ×3 на месте.
5. **Мост.** `GET /v1` 200 (`writes_enabled: false`, `voice_stations [1,2,10]`); `POST /v1/stations/10/voice` →
   `409 voice_control_unsupported` (29–66 мс) без обращения к колонке; `voice-budget` для 10/1/2 — 12 с.
6. **Журнал.** Семплер 11:18:49–11:24:10 (33 замера): после 11:13:08 строк нет; по `station_llm` 0 ERROR, только
   стартовые WARNING — 1 про непроверенную интеграцию и 5 про `default_name` (те же, что в 0.3.2).

Откат — §5, шпаргалка на Фрегате `/config/rollback/ROLLBACK-station_llm-0.3.3.txt`.

### Что выяснилось попутно

«<устройство> не отвечает» на команды дому — не следствие этой выкладки: последняя такая реплика была 5 декабря в 23:13,
а home-маршрут агента ходит в HA напрямую (`HOME_HA_URL`), минуя мост. Причина — в agent-service: пустой список
`entities` в `HOME_HA_ALLOW` (`secrets/agent/runtime.env`), из-за него `src/home/guard.ts:12` отклоняет любой
светильник (`entity_not_allowed`, вызова в HA нет), а `src/home/dispatch.ts:170` любой отказ, кроме `executed`,
`no_op` и `unconfirmed`, озвучивает как «не отвечает».

**Починено 6 декабря в 12:01, без правки кода.** Список очистился ручной правкой строки `HOME_HA_ALLOW` в `runtime.env`
между 30.11 03:13 (последнее `executed` — Гирлянда, то есть список тогда был непустым) и 02.12 00:12:21 (копия `st10-lanes`
уже с `[]`). Последнее сохранённое непустое значение — `["light.kabinet"]` (29.11 02:54). Это не выкладка (образов агента
29.11 03:45 — 02.12 00:50 нет) и не правка `st10-lanes` (она поменяла только `LANES_CLASSIFIER_STATIONS` и
`YANDEX_SERVICE_STATIONS`); сценария, истории оболочки и журнала сеанса с этой правкой нет, автор не зафиксирован.
В `entities` вписаны `light.kabinet`, `light.kukhnia`, `light.girlianda` и два светильника Гостиной
(`…tualet_osveshchenie`, `_2`); агент пересоздан тем же образом (`facade-private-20261206`, `--no-deps`, без сборки).
Проверка настоящим путём — `POST /v1/chat/completions` в работающий агент от имени станции 1, без обращения к колонке:
«включи гирлянду» → `executed`, на шине HA `call_service light.turn_on` в 12:10:51.143, состояние `off → on`;
«выключи гирлянду» → `executed`, `light.turn_off` в 12:10:53.734, `on → off`. В аудите это два хода Кабинета в 12:10.
Откат — `rollback/home-allow-20261206-120118/` (`runtime.env.before`, `ROLLBACK.txt`: вернуть только строку
`HOME_HA_ALLOW=` и пересоздать агента).

Тогда же перезагружена запись `lixiang_auto` (12:15, `POST …/config/config_entries/entry/<id>/reload`): `setup_error` →
`loaded` за 258 с, вернулись 168 сущностей из 169; `sensor.ulitsa_mashina_chong_dian_shang_xian` осталась `unavailable`.
Причина `setup_error` — настройка не уложилась в лимит этапа загрузки Core 300 с (`detect_features` в executor).

Не выложено: локальный `agent-service/dist/` пересобран из рабочего дерева и отличается от образа (`home/dispatch.js`,
`guard.js`, `ha.js`, `routes/data.js`, `auth.js`). В образе отказ по списку по-прежнему звучит как «не отвечает», повтора
при «холодном» первом соединении через проброс `127.0.0.1:18123` нет (в проверке 6 декабря одно такое падение из четырёх
разовых подключений; работающий агент не затронут).

## 8. Проверка после пересоздания agent-service

После каждого пересоздания `agent` — до объявления «выложено» — запускать `agent-service/deploy/home-smoke.sh` на Mac mini
(с рабочего места, без копирования файла):

```sh
ssh mac-mini 'sh -s' < agent-service/deploy/home-smoke.sh                            # только чтение и синтетические голосовые ходы
ssh mac-mini 'sh -s -- --toggle light.girlianda' < agent-service/deploy/home-smoke.sh   # дополнительно включить и выключить Гирлянду
```

Скрипт ничего не чинит и колонок не касается. Ключ станции 1 берётся из копии `runtime.env` моста Кабинета
(`rollback/bridge-env-48-20261127.env`, единственная на mini), админ-токен — из `secrets/agent/runtime.env`, токен шлюза
не выходит из его контейнера; новый ключ не выпускается.

Что проверяется: контейнер `healthy`; голос `0.0.0.0:4100 → 4110`, админка только `127.0.0.1:4101` и не отвечает с LAN;
бюджет 12 с у станций 1, 2, 10; домашний маршрут включён; каталог HA и состояние Гирлянды кодом домашнего маршрута,
без переключения, и сухой прогон команды («уже включена/выключена», без вызова сервиса); голосовой ход от имени
станции 1 «Кабинет» с общим вопросом — код, время, запись `dispatch.turn` с маршрутом мозга и реплика в общей сессии
«Колонки». С `--toggle` — включение и выключение с проверкой состояния и возвратом в исходное.

Каждая строка — «пройдено» или «не пройдено» и одно число; любое «не пройдено» — код выхода 1. «Выложено» — только когда
пройдены все строки.

Прогон 6 декабря в 13:36 МСК на образе `station-vision-socket-r7` (агент пересоздан в 13:25): пройдено 17 из 17, 5 с.
Голосовой ход — HTTP 200 за 3186 мс, ответ «4», маршрут мозга в аудите, реплика в сессии «Колонки»; каталог — 540
сущностей; Гирлянда `off`, вызовов сервиса 0. С `--toggle` на проде не запускался.

На проде не запускать корневые `agent-service-e2e.sh`, `agent-service-e2e2.sh`, `agent-service-e2e3.sh`: они ходят
на `127.0.0.1:4100` и делают `POST /admin/stations/1/key` — ключ настоящей станции 1 перевыпускается, и Кабинет отвалится.

## 9. Что дальше: голос Гостиной по SSH

«Не поддерживается» — не конец: на Гостиной уже поднят SSH, и root по SSH читает и пишет каталог моста. Панель умеет
менять голос такой колонки по SSH, ничего на ней не устанавливая ([station-voice-ssh.md](station-voice-ssh.md)).
Готовы код, тесты (панель — 108 из 108), отдельная пара ключей и обновлённый `set-voice-control-flag.sh` (`ssh`,
`ssh-off`); не выложено: прод-реестр не менялся, к колонкам не обращались, контейнеры не пересоздавались.

Переход — после выкладки панели: строка ключа панели в `authorized_keys` Гостиной (без перезагрузки, с резервной
копией) → проверка чтения из контейнера → `set-voice-control-flag.sh 192.168.88.27:5555 ssh` (одним шагом снимает
флаг и ставит `voice_transport: "ssh"`) → выбор голоса в HA. Откат — `set`, затем `ssh-off`. Исполняет другой
исполнитель после проверки владельцем; процедура, ожидания и допущения — в [station-voice-ssh.md](station-voice-ssh.md),
раздел «Порядок перехода».

Рабочая копия `set-voice-control-flag.sh` на mini — прежняя, умеет только `set` и `unset`: перед `ssh` заменить её
версией из этого репозитория. После перехода `check-voice-10.sh` для станции 10 ждёт обычный документ голоса,
а не документ возможности.
