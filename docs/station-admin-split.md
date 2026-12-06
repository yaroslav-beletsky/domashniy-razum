# Разделение голосового и административного API

## Топология

- Публикация `0.0.0.0:4100:4110` доступна на всех интерфейсах Mac mini, включая Tailscale. Адрес `192.168.88.207` принадлежит macOS, а не VM Colima: Docker внутри VM не может привязаться к нему напрямую. На опубликованном голосовом listener нет Facade и `/admin`. Admin публикуется только как `127.0.0.1:4101:4101`.

| Клиент | Адрес |
| --- | --- |
| Колонки и проверки с хоста | `http://192.168.88.207:4100` → контейнерный `4110`; `/health` внутри контейнера — `http://127.0.0.1:4110/health` |
| Gateway | `http://station-llm-agent-prod:4100/internal/openclaw/v1` (существующий bearer; контейнерный 4100 не публикуется) |
| Панель | `http://station-llm-agent-prod:4101` по сети `home` |
| HA-адаптер | `http://agent:4101` по сети `station-llm-prod` |
| Владелец с Mac mini | `http://127.0.0.1:4101/admin/...` |

## Актуальный Compose

Единственный набор, в этом порядке: базовый `docker-compose.yml` на Mac mini, действующее описание панели и HA `rollback/admin-split-preflight.dGIfLC/live/clients.compose.yml`, затем итоговый `facade-private.compose.yml` из репозитория. Промежуточные overlay не нужны. `!override` полностью заменяет список публикаций Agent; 3111 и 4120 не меняются.

На Mac mini положите актуальный `agent-service/deploy/facade-private.compose.yml` из репозитория в каталог стека. Проверка без применения и без вывода секретов:

```sh
cd ~/Documents/docker/station-llm-prod
docker compose -f docker-compose.yml \
  -f rollback/admin-split-preflight.dGIfLC/live/clients.compose.yml \
  -f facade-private.compose.yml config --quiet
```

Проверка владельца на Mac mini (в ранее открытой zsh сначала `source ~/.zshenv`):

```sh
printf 'Authorization: Bearer %s\n' "$AGENT_ADMIN_TOKEN" |
  curl -fsS -H @- http://127.0.0.1:4101/admin/voice-settings
```

## Allowlist (пути относительно `/admin`)

| Роль | Операции |
| --- | --- |
| HA и панель | `GET /stations`, `/agents`, `/audit`, `/stations/:id/config`, `/stations/:id/voice-budget`; `POST /stations`; `PUT /stations/:id/agent`, `/stations/:id/config`; `PATCH /stations/:id/voice-budget`. |
| Только HA из сервисных ролей | `GET /stations/:id/agent`, `/stations/:id/turn-stream`; `POST /stations/:id/reboot`, `/stations/:id/restart-bridge`. |
| Только панель из сервисных ролей | `GET /agents/:id`, `/mcp`, `/mcp/:id/tools`, `/stations/:id/local-control`; `PATCH /stations/:id`, `/agents/:id`; `POST /agents`, `/agents/:id/test`, `/stations/:id/local-control`, `/stations/:id/config/rollback`, `/stations/:id/key`; `DELETE /agents/:id`, `/stations/:id/key`. |
| Владелец | Все перечисленные; дополнительно глобальные voice settings, delay probe, изменение/refresh MCP и его секретов, очистка сессий, owner MCP view. Неизвестные сочетания метода и пути запрещены для всех. |

Клиентский код не меняется. Панель выпускает и отзывает ключи для штатной привязки колонки; HA ключей не получает. Маршрут панели `/api/stations/:id/control` не вызывает agent-service для reboot или restart-bridge, поэтому эти права панели не выдаются. Изменения MCP — отдельный вызов владельца, не второй привилегированный токен в клиенте.

## Выкладка и откат

- Перед согласованной выкладкой — пробный пуск на loopback с копией SQLite, сохранение образов и конфигурации в защищённый каталог. Три токена уже раздельные; при выкладке Agent их не менять. Снаружи проверять `/health` (200), Facade и `/admin` (404), недоступность 4101; из Docker-сети Facade без bearer даёт 401. HA Core, Gateway и Dahua не трогать.
- Предпочтительный откат — предыдущий проверенный образ, совместимый с той же схемой трёх listener, без восстановления боевой SQLite или токенов. Исторический откат изоляции Facade снова откроет Facade на 4100, хотя `/admin` останется на loopback. Это аварийная процедура, не рабочий набор файлов.
- Откат до разделения админки возвращает `/admin` на все интерфейсы (включая Tailscale) с одним токеном. Только по решению владельца. Старые сценарии `voice-sequence`, `voice-budget`, `facade-gateway-policy`, `brain-split` и `openclaw-station-rename` не применять для текущей версии: они могут поднять прежний Agent без принятого набора. Исторические копии — в `rollback/admin-split-preflight.dGIfLC/before/` и `rollback/facade-private-20261206/`.

Каталог `live/` и `panel-admin-entry.sh` в этой папке сейчас нужны работающему Compose. Не удалять каталог при очистке бэкапов.

## Отдельная выкладка Vision: ждёт согласия владельца

- Sidecar сможет читать `openclaw.json` и шесть его копий; RO bind не исключает чтение архивов. Права не менялись. До явного согласия на чтение всех версий каталог не монтировать. Отдельно нужны согласие на включение и маршрут кадров, а также приёмка сохранения вложений на изолированном HTTP-пути.
- [Пакет включения, приёмка и откат](../agent-service/deploy/station-vision-release/ACCEPTANCE.md). Целевой alias — `cx-gpt-6-luna`, 12/12 в фазе 1. `config.patch` нужен лишь для административной установки селектора; runtime читает модель только из локального сокета. Агента `vision` не запускать.
- Откат Vision возвращает принятый `facade-private-20261206` и три listener без Vision mount, затем убирает reader. Пока Vision включён, пересоздание Agent через базовый набор без Vision выключит инструмент.
