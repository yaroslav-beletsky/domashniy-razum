# Родной MCP OpenClaw (этап 3)

MCP-серверы, подключённые **напрямую к гейтвею OpenClaw** (`mcp.servers` в
его конфиге). Гейтвей сам держит stdio/http-сессии и сам вызывает серверы из
хода агента. Наш `agent-service` не исполняет эти тузы — он только
маршрутизирует ход в нужного агента по lane и держит второй контур защиты.

Отличие от file mode (`docs/mcp-file-mode.md`): там реестр и исполнение —
наш `agent-service`, тузы попадают в массив `tools` хода с префиксом
`mcp__<slug>__`. Здесь тузы «deferred»: гейтвей прячет их за
`tool_search`/`dispatch_action`, в массиве `tools` их **не видно** — это
нормально, не признак поломки.

## Где конфиг и как править

Канонический источник — host-файл на `.207`:

```
~/Documents/docker/openclaw-station-test/openclaw.json    # секция mcp
~/Documents/docker/openclaw-station-test/secrets/runtime.env  # ${ENV} для секретов
```

Правка + рестарт контейнера:

```
ssh yaroslav@192.168.88.207
vi ~/Documents/docker/openclaw-station-test/openclaw.json   # mcp.servers
docker restart openclaw-station-test
```

CLI `openclaw mcp add …` работает только на **остановленном** гейтвее и
затирается следующим рестартом (entrypoint перезаливает host-файл в volume).
Пользуйтесь правкой host-файла.

## Добавление сервера

```jsonc
  mcp: {
    sessionIdleTtlMs: 3600000,
    servers: {
      "my-server": {
        command: "node",              // stdio: команда внутри контейнера
        args: ["/home/node/.openclaw/workspace/my-server.js"],
        // http-вариант: url: "http://host.docker.internal:19661/mcp"
        enabled: true,
      },
    },
  },
```

- Имя тула у гейтвея: `<safeServerName>__<tool>` (НЕ `mcp__…`).
- Секреты — **только** `${ENV_VAR}`-ссылками из `secrets/runtime.env`,
  литералами нельзя.
- Вкл/выкл одного сервера: `enabled: true/false`. Выключить всё —
  опустошить `servers: {}`.
- Скрипты stdio-серверов, которые должны переживать рестарт, кладите в
  volume `openclaw-station-test-state` (`/home/node/.openclaw/…`), а не в
  слой контейнера.

## Проверка

```
docker exec openclaw-station-test openclaw mcp list    # список
docker exec openclaw-station-test openclaw mcp status  # транспорт/health
# UI гейтвея: https://openclaw.home.ru/settings/mcp
```

## Lane-гейт: MCP только на общих вопросах

MCP разрешён **только в lane `general`** — бытовые команды (lane home) и
сервисные фразы ходят без MCP. Два независимых контура:

1. **Гейтвей (главный).** `agents.entries.main.tools.deny: ["bundle-mcp"]`
   в том же `openclaw.json`: агент `openclaw/main` не получает MCP-тулов
   вообще (в т.ч. в `tool_search`). Проверено на приёмке: main о тузе
   отвечает «не зарегистрирован», general — вызывает.
2. **Facade (второй, fail-closed).** `agent-service` помечает промпт
   маркером `[station-lane: …]`; без маркера или не-general — MCP-тузы
   вырезаются из массива `tools` (`mcp__…` всегда, `<server>__…` из
   `OPENCLAW_MCP_SERVERS`). Audit: `facade.mcp_gate`. Контур страховочный:
   у родного MCP тузы deferred и в `tools` обычно не попадают.

Env `agent-service` (`.207:~/Documents/docker/station-llm-prod/secrets/agent/runtime.env`):

```
OPENCLAW_AGENT_TARGET=openclaw/main            # lane home → main (без MCP)
OPENCLAW_AGENT_TARGET_GENERAL=openclaw/general # lane general → general (MCP)
OPENCLAW_MCP_SERVERS=                          # имена серверов из mcp.servers, через запятую
```

`OPENCLAW_MCP_SERVERS` заполняйте теми же именами, что в `mcp.servers`
гейтвея — это список для fail-closed фильтра facade. Пусто — серверов нет.

## Ограничения (из приёмки 2026-11-27)

- Голосовой дедлайн хода 12 с (brain). MCP-цикл у гейтвея — несколько
  модельных раундов; на медленной модели ход может обрезаться фолбэком
  «Не успел ответить, повтори». Это свойство дедлайна, не гейта.
- Имена серверов в `OPENCLAW_MCP_SERVERS` не синхронизируются
  автоматически с конфигом гейтвея — держите списки руками.

## Откат

- Конфиг гейтвея: `openclaw.json.bak-native-mcp-20261127` рядом с конфигом.
- Env агента: `rollback/runtime.env.bak-native-mcp-20261127-native-mcp`
  в `~/Documents/docker/station-llm-prod`.
- Код: этап не закоммичен, откат = git checkout.
