# legacy-orchestration-20261129

Восстановление старой голосовой оркестрации agent-service из образа
`station-llm-agent:prod-before-ha-power` (digest d4b5073, сборка 29.11.2026 03:39 MSK)
в отдельный каталог. Репозиторный `agent-service/`, прод и git не тронуты.

## Источник и метод

1. `dist-old/` — распакованные файлы образа (`docker run --rm station-llm-agent:prod-before-ha-power cat /app/dist/...`), эталон сверки. `routes_data.js`, `alfred_service.js`, `alfred_live.js` добавлены только как доказательство по режиму станции, в `src/` не восстанавливались.
2. `src/` — восстановление по журналу `session_message` (patch / write / shell-замены). Базы файлов — копия репозитория на mini от 29.11 01:29 (`~/Documents/docker/station-llm-prod/src/agent-service`), для `home/dispatch.ts` — `write` 01:32:57.
3. Сверка — нормализованное сравнение: снимаются комментарии, `const/let/var/as/readonly/declare/private`, TS-аннотации и пробелы; затем сравнение литералов, вызовов и их порядка с `dist-old/`.
4. `home/query.ts`, `home/guard.ts`, `home/ops.ts`, `home/types.ts`, `lanes/*`, `llm/*` не входили в задание и здесь отсутствуют; без них каталог не собирается.
5. Хунков, вставленных «по смыслу» без попадания в журнал, не осталось: все расхождения с dist — только TS-аннотации, которых в dist нет. `RECON-UNVERIFIED` в файлах поэтому не встречается.

## Функции

| Функция | Файл | Функция в коде | Статус сверки | Доказательство по аудиту до 02.12.2026 |
|---|---|---|---|---|
| Режим каталога (детальный readback светильников) | `src/config.ts`, `src/home/ha.ts` | `homeHaCatalogLights` (config), `readCatalog(lightDetails)`, `call(...grant)` | сверен полностью | `dispatch.turn home/executed` 29.11 14:35 `light.girlianda`; `no_op` 16:21 (каталог с деталями и grant) |
| Быстрые ответы о состоянии и датчиках | `src/voice/dispatch.ts` (+ `home/query.ts` вне задания) | `queryState`, `HomeQuery` | сверен полностью | `home.query` через `tools.call` 02.12 20:54 `devices/гирлянда` (первый вызов, после среза); `dispatch.turn` home-маршрут |
| Запрет записи в пробовом режиме станции | `src/voice/dispatch.ts`, `src/home/dispatch.ts`, `src/tools/registry.ts` | `readOnly: alfred_mode === dry_run \|\| shadow`, `opts.readOnly` → rejected, `ctx.mutations === "block"` | сверен полностью | до 02.12 станции в `live` (`station_config_history` 02.12 00:51, `alfredMode:"live"`), `tools.call` до среза — 0; блок не срабатывал |
| Отбор безопасных целей | `src/home/dispatch.ts` | `controllableTargets`, `unsafeLightState`, `vetoClass`, `NON_LIGHT`, `DANGER` | сверен полностью | `voice.final rejected` «Такой лампы не нашла» 29.11 13:43, 30.11 16:04, 02.12 00:54 |
| Имена ламп и псевдонимы | `src/home/dispatch.ts` | `lightNames`, `matchHomeLabel`, `GENERIC_NAME`, `LIGHT_LABEL` | сверен полностью | «Выключила Гирлянда» 29.11 14:35, «Включила Гирлянда» 29.11 16:21; `secrets/agent/alfred-bindings.json` (mtime 26.11) |
| Сопоставление по комнате | `src/home/dispatch.ts` | `homeScope`, `stationRoom` | сверен полностью | те же `dispatch.turn` со станций `192.168.88.79-5555` / `192.168.88.48-5555` |
| Уточнения с памятью | `src/voice/dispatch.ts` | `remember`/`takePending`, `CLARIFY_TTL_MS` | сверен полностью | `outcome:clarify` в аудите до 02.12 — 0, владелец не дошёл |
| Выбор канала (мультиканальное реле) | `src/home/dispatch.ts`, `src/home/ha.ts` | `computedName`/`actuatorCounts`, sibling entities в детальном readback | сверен полностью | гирлянда однорелейная — сценарий в аудите не отличён |
| Яркость и цвет | `src/home/dispatch.ts` | `supported_color_modes` (`brightness/color_temp/hs/xy/rgb/rgbw/rgbww/white`) в `lightNames` | сверен полностью | только допуск сущности как лампы; отдельных set-команд и их аудита нет |

Статусы: «сверен полностью» — литералы и порядок вызовов совпали, отличия только TS-типы; «сверен частично» — перечислены несовпадения; «только текст из журнала» — сверка невозможна без ручной подгонки.

## Есть в dist, но не найдено в журнале

Функциональных фрагментов нет. В `dist` отсутствуют только TS-аннотации/интерфейсы и parameter property, которых в журнале нет по определению (исходники TS их содержат). Единственная несверяемая единица — `routes/data.ts` (в задание не входил, но именно он читает `alfred_mode` для `mutations`; выдержка ниже по распакованному `dist-old/routes_data.js:234`).

## Режим станции и место запрета записи (старый код)

Режим — поле `stations.alfred_mode`, значения `off \| shadow \| dry_run \| live` (комментарий `config.js:113`). Определение и запрет записи:

- `routes/data.js:234`: `const mutations = authed.station.alfred_mode === 'dry_run' ? 'block' : 'allow';` — dry_run превращается в `block` до выбора маршрута; `mutations` уходит и в `runOpenClawTurn`, и в legacy `runAgent`.
- `voice/dispatch.js:106`: `readOnly: station.alfred_mode === 'dry_run' \|\| station.alfred_mode === 'shadow'` — домашний fast path не отправляет POST.
- `home/dispatch.js:200-201`: `if (opts.readOnly) return { ...fail('rejected', 'Тестовый режим: команду не отправляла.'), entity }`.
- `tools/registry.js:268-274`: `if (ctx.mutations === "block")` — аудит `tools.call` с `outcome:"blocked"`, ответ `blocked (dry_run)`, «Пока не выполняю: режим без изменений», исполнитель не вызывается.
- Alfred fast path: `alfred/service.js:373-375` и `alfred/live.js:184-195` — POST только при `live` И станция в allowlist И устройство в allowlist; иначе `dry_run`/`shadow` отвечают планом без записи (`shadow` — только `alfred.shadow` в аудит).

Служебный `dry_run`-маршрут (`config.js:176-187`, `dryrun-route.js`) — отдельная opt-in привязка станция+агент к изолированному обработчику, к `stations.alfred_mode` отношения не имеет.

## Проверка

Нормализованное сравнение на 06.12.2026: `config.ts` 4 расхождения, `home/dispatch.ts` 19, `home/ha.ts` 45, `openclaw/client.ts` 3, `loop/brain.ts` 19, `tools/registry.ts` 21, `alfred/catalog.ts` 11, `voice/dispatch.ts` 12, `openclaw/native-general.ts` 3 — все расхождения только в TS-типах (вставки и удаления — токены аннотаций; см. хвостовые комментарии `СВЕРКА` в каждом файле).
