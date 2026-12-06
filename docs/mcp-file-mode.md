# MCP file mode — конфиг серверов владельца (этап 2 lanes-mcp)

Родной MCP гейтвея (`mcp.servers` в конфиге OpenClaw, без нашего реестра) —
см. `docs/openclaw-mcp.md`. Эта дока — про наш file mode.

Файловый режим MCP: канонический источник MCP-серверов — YAML-файл владельца,
а не БД/admin-панель. Реализация: `agent-service/src/mcp/owner-config.ts`
(парсинг/валидация), `agent-service/src/mcp/owner-registry.ts` (hot reload,
кэш tools, проекция, исполнение). Handoff: `.opencode/handoffs/lanes-mcp.md` §3.

## Включение

```
MCP_SERVERS_FILE=secrets/agent/mcp-servers.yaml   # непусто → file mode
MCP_ENABLED=1                                     # 0 — глобальный kill switch всего MCP
MCP_MAX_TOOLS=20                                  # потолок MCP-tools в промпте хода
```

- `MCP_SERVERS_FILE` пуст (default) — file mode выключен, действует прежний
  DB-режим (`/admin/mcp` CRUD, health-луп `mcp/pool.ts`) без изменений.
- `MCP_ENABLED=0` — не проецируются ни файловые, ни DB-серверы; watcher и
  соединения не поднимаются.
- В file mode `/admin/mcp` (POST/PATCH/DELETE/refresh) отвечает **409** —
  файл канонический; SQLite `mcp_servers` — только runtime-статус старого
  режима. Диагностика: `GET /admin/mcp/owner` (файл, hash, серверы, имена
  tools, omitted — без секретов).

## Формат файла

```yaml
version: 1
defaults:
  timeout_ms: 2500   # 200..30000
  max_tools: 20      # 1..50, лимит инструментов одного сервера
servers:
  - slug: notes                      # [a-z0-9][a-z0-9-]{0,38}, уникальный
    transport: http                  # http | sse | stdio
    url: http://host.docker.internal:19661/mcp
    enabled: false                   # по умолчанию false — opt-in по имени
    env:                             # http/sse: заголовки; stdio: env контейнера
      Authorization: "$MCP_NOTES_TOKEN"   # $REF → secrets/agent/mcp.env (0600)
  - slug: memory
    transport: stdio
    image: mcp-memory:local          # обязан быть в MCP_STDIO_ALLOW; docker run --pull=never
    args: ["--mode", "ro"]
    env:
      MEMORY_PATH: /data/memory.json
    enabled: false
    timeout_ms: 5000
    max_tools: 5
```

Правила валидации (ошибка отклоняет файл целиком, рабочий набор не трогается):

- `version: 1` обязателен; неизвестные поля — ошибка.
- http/sse: `url` http(s) **без userinfo и query** (секреты — только через
  env/`$REF`); stdio: `image` из `MCP_STDIO_ALLOW` (автоскачивания нет,
  `docker run --pull=never`, read-only, `--cap-drop ALL`, сеть `home`).
- env-значения: `$REF` (имя из secret store; отсутствующий ref — ошибка
  кандидата) либо несекретный литерал.
- Канонический порт: `timeout_ms` 200..30000, `max_tools` 1..50.

## Hot reload (§3.3)

- `fs.watch` + опрос mtime/size (2 с) — работает в docker bind-mount.
- Битый/отсутствующий файл → **last-known-good** остаётся, audit
  `mcp.config_invalid` с причиной; идентичный hash — no-op.
- Валидный файл → мгновенный swap: удалённый/выключенный сервер теряет
  инструменты немедленно; новые/изменённые — асинхронный connect + `tools/list`
  с таймаутом сервера; неудачный refresh не отбирает ранее полученные tools.
- Включение/выключение (`enabled`) не рвёт кэш/соединение — действует через
  проекцию.

## Проекция в промпт (§3.4)

- Имена: `mcp__<slug>__<upstream_tool>`; дубликаты канонических имён
  отбрасываются (audit).
- Лимиты: per-server `max_tools`, глобально `MCP_MAX_TOOLS` и бюджет
  ~12000 симв. сериализованных дескрипторов; излишки — `omitted`
  (audit `mcp.registry`, `GET /admin/mcp/owner`).
- `side_effect`: `annotations.readOnlyHint === true` → `read`, иначе `write`
  (fail-closed: не объявил — мутирующий).
- MCP видит **только lane `general`** (§1.5): `home`/`yandex_service`/
  `clarify` и выключенный классификатор — без MCP. Каталог агента
  (`agents.tools_enabled`) фильтрует поимённо; `*` — все.

## Контракт исполнения (§3.5)

- `operation_id` создаётся **до** upstream-вызова для write; ровно один
  вызов, retry нет ни в одном исходе.
- Исходы: ok → `executed`; `isError` → `rejected`; connect-сбой (запрос не
  уходил) → `unavailable`; таймаут/обрыв после отправки write →
  `unconfirmed` + `mutated` (после этого повтор и fallback запрещены).
- Таймаут вызова: `min(timeout_ms сервера, остаток дедлайна хода)`.
- dry_run станции: write блокируется до исполнителя (`rejected`).
- Счётчик «одна мутация за ход» общий (brain, по `side_effect`).

## Откат (§5.3)

- Вернуть прежний known-good YAML или выключить сервер/инструмент — действует
  на новые ходы; начатая write не повторяется.
- `MCP_ENABLED=0` — MCP off целиком, Home не затронут.
- Полное выключение file mode: убрать `MCP_SERVERS_FILE` из env и перезапустить.

## Операционные заметки (живая проверка 27.11.2026)

- **Каталог агента меняйте через admin API, не sqlite-клиентом с хоста.**
  Прямая правка `agents.tools_enabled` через `sqlite3` на macOS-хосте
  коммитится в файл, но работающий контейнер (colima/virtiofs) может не
  увидеть её до первой собственной записи в БД — ходы продолжат читать
  старый каталог. Проверено живьём: ход с registry `7aee05bc81` вместо
  MCP-снапшота; после записи изнутри контейнера тот же каталог подхватился.
  Ключи MCP-серверов ($REF) — только в `secrets/agent/mcp.env`.
- Ротация секрета: смена значения `$REF` в secret store подхватывается
  без правки YAML (reload пере-раскрывает ссылки, соединение пересоздаётся
  по env-отпечатку — заголовки запекаются при connect).
- Диагностика хода: `audit` события `mcp.*`/`tools.call`/`brain.openclaw`
  (поле `registry` = версия снапшота хода) + `OPENCLAW_FACADE_DUMP` —
  полный промпт и toolNames каждого model-вызова через фасад.

