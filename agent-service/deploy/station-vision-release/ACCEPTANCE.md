# Station Vision — критерии выпуска

1. Граница принята Аудитором: права Linux на named volume, только Gateway `rw` и Agent `ro`, дополнительная группа `31040` только у Agent. Без `SO_PEERCRED` и токена; не защита от администратора Docker/VM. `station-vision-enable.sh GATEWAY.json AGENT.json PLUGIN_DIR HOST_CONFIG_DIR` проверяет полные рендеры, один `read_only` bind с проверенным source вне config/state и хеши плагина. Запускать на хосте Compose с контекстом нужного Gateway; имя тома state и его mountpoint проверяются через `docker volume inspect`. До окна дополнительно сверить фактические монтирования Docker, основной GID и отсутствие выдачи группы в других проектах.
2. Строка пути в `.last-good` допустима. Ни включение, ни откат не читают и не восстанавливают `.last-good`: только явные ревизионные патчи живого конфига и закреплённый Compose.
3. План включает глобальный `plugins.enabled` только атомарно с `allow: ["station-vision-model"]`, только при пустом исходном `allow` и нуле активных плагинов. Preview читает `config.get {}`, сверяет байты хостового и контейнерного файлов и совпадение сохранённой и применённой ревизий. `baseHash` — непрозрачная ревизия Gateway, не SHA-256 файла. В проде новый план не запускался и патч не применялся.

`sh test-socket-gateway.sh IMAGE` на MacBook проверяет рабочий сокет, смену и очистку alias через Gateway RPC, права и сетевую поверхность. Это не тест браузерного Control UI. Gateway UID/GID `1000:1000`, Agent `0:0`; на стенде Agent получает `31040`. Каталог готовится отдельно, плагин вызывает `lstat`, `chmod` и `unlink` только для `model.sock`, не меняет `umask` и не читает файлов конфигурации.

На фикстурах подтверждены сохранение чужих `paths`/`allow` в preview и ноль снимков/загрузок при обрыве, `null`, неправильном ответе, неизвестном alias и `supports_vision: false`. Каталог проверяется заново для каждого хода: прежний положительный результат не маскирует недоступность `/model/info`. Это не проверка реального патча через UI или счётчика живого Dahua. Проверка полного набора имён `brain`, сравнение маршрутов и точечный откат через Gateway остаются критериями допуска.

С Agent r7 прошли `test-socket-gateway.sh` (включая `null` при втором ключе `model`, отказ отката массива без `replacePaths` и отдельную лабораторную проверку `/readyz` штатного Gateway после снятия bind со старой `.last-good`) и `station-scene-lab.sh` (645 мс, один JPEG у нужного сообщения, WebChat и повторное чтение). Фикстуры не заменяют проверку голоса и истории на одном состоянии до и после отката. Сравнены TCP listeners, Docker PortBindings и ответы на выбранных HTTP-путях, не полный инвентарь HTTP-роутера. Браузерный Control UI, MCP 122/29/51 и доступ с Linux-хоста VM не подтверждены.

## Только после выполнения критериев, в согласованное окно

- Закрепить исходные `.Image`, кандидаты и обезличенный diff. До и после каждой записи выполнить сверки из `docs/station-vision-gateway-window.md`. Не печатать полный конфиг, токены ревизии или секреты. Не изменять чужие allow, paths и entries. Luna — только при отсутствии ключа, не при пустом значении; объект `model` с другими ключами не даёт alias.
- Проверить отсутствие UID/GID `31040` и `31041` в macOS и Colima. Подготовить отдельный bind вне config/state (каталог `0755`, файлы `0644`, владелец деплоя), проверить SHA-256. Создать только `station-vision-rpc`; выставить UID фактического Gateway, GID `31040`, режим `2750` (`chown` до `chmod`). Gateway `rw`, Agent `ro`.
- Один раз пересоздать Gateway на закреплённой накладке, проверить сокет `0660`, прогреть MCP и сравнить имена `tools.effective` (122, Dahua 29, MikroTik 51), прежние запреты и WebChat. Только после этого пересоздать Agent с `--no-deps --pull never`, проверить границы портов и синтетический голосовой ход. Захват реального кадра требует отдельного согласия.
- Откат: см. инструкцию окна (`primary` или `fallback`, явный выбор). Обе формы возвращают глобальный флаг и прежнее состояние `plugins.allow` одним патчем; допускается `replacePaths` для `plugins.allow` и, только в основной форме, для `plugins.load.paths`. Если Gateway откажет, не менять образы и не обходить проверку. Не восстанавливать `.last-good`, весь конфиг, SQLite или историю.

Сценарный прогон 2026.11.8: обе формы приняты для двух исходных конфигов — без ключа `allow` и с явным `allow: []`. В первом случае ключ удалён через `null`, во втором сохранён пустой массив. Прежние `enabled` и `primary` восстановлены. Активных плагинов и сервисов ноль до смены образа и после старта штатного Gateway без bind. Изменённый порядок/состав путей блокирует основную форму, чужой `allow` блокирует обе. При запасной форме после снятия bind остаётся ожидаемое предупреждение о недоступном пути.

Подготовленные команды (не запускать до допуска; `GATEWAY_UID` и `GATEWAY_IMAGE` заранее сверить с зафиксированными значениями):

```sh
umask 077
target="$HOME/Documents/docker/openclaw-station/plugins/station-vision-model"
install -d -m 0755 "$target"
for f in index.mjs openclaw.plugin.json package.json SHA256SUMS; do
  install -m 0644 "plugin/$f" "$target/$f"
done
(cd "$target" && shasum -c SHA256SUMS)
docker volume create station-vision-rpc
docker run --rm --pull never --network none --user 0:0 \
  --mount type=volume,source=station-vision-rpc,target=/run/station-vision,volume-nocopy \
  --entrypoint sh "$GATEWAY_IMAGE" -ec 'chown "$1":31040 /run/station-vision; chmod 2750 /run/station-vision' sh "$GATEWAY_UID"
```
