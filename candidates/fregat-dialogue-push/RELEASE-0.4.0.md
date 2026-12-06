# «Диалог» 0.4.0 — локальный кандидат

| ID | Название для карточки | Device в allowlist |
| --- | --- | --- |
| 1 | Кабинет | `192.168.88.48-5555` |
| 2 | Детская | `192.168.88.79-5555` |
| 10 | Гостинная | `192.168.88.27-5555` |

Это **ожидаемые** пары, не результат проверки прода. Девопс сверяет в одной согласованной проверке инвентарь агента, фактическое устройство и HA subentry (строгий числовой ID, точная строка device, единственная пара без коллизии). Есть историческое расхождение: `.48` ранее фигурировала как `id=6` в `docs/KB.md`, а `id=10` встречался с другим названием. При несовпадении — остановиться, не перенумеровывать и не расширять список на месте. Будущие регистрации не включаются автоматически.

Станции запрашиваются последовательно, каждая со своим подписанным selector, challenge и снимком; 12 с между попытками запустить цикл, при занятом sender цикл пропускается. Нет объединения ASR и TTS, общего снимка, realtime или подтверждения playback. Core держит отдельный срок до 25 с для каждой станции, только RAM; Recorder/bus/state не используются. Чтение требует TLS, HA-admin и совпадения entry/station; это не ACL по комнатам для разных администраторов. Отдельные ключи проекции и записи сохраняются; ни один публичный ключ не входит в архив.

## Локальные артефакты и проверка

- `out/station_llm-dialogue-0.4.0.zip`: SHA-256 `40b5d771cf531be5b0a64b9ce0d87d7cc80cdb8cdacdf97013f627b21c69e8fb`; две упаковки совпали.
- Colima `linux/arm64`, тег `station-llm-ha-bridge:fregat-dialogue-multi-0.4.0-local`, локальный image ID `sha256:8a7f02fac18cabebf50bb903753f3fe8cbb8e95ae6675dc2dd0c67ea93494771`; точная база `sha256:4349b3e4b7b2c44ddd6d1cc1e56baba0c73483aaed581b85e0404748f2a98244` + один COPY. Файлы сверены без запуска контейнера. Это не registry digest; повторяемость ID не заявляется.
- `HA.sha256`: `afabd095751c8788825d99e8259451b50628e603ed5782552080f890eb1ea92b`; `BRIDGE.sha256`: `2af61f2290b300c99cb28662ce20f0a73d666e3aff4872b68e53eac1c5d8fb84`; отдельно `macos/SHA256SUMS`.

Из каталога кандидата (Node 22, OpenSSL, Python fixtures):

```sh
sh prepare.sh && python3 pack.py
(cd out/ha/station_llm && shasum -c ../../../HA.sha256)
(cd out/bridge && shasum -c ../../BRIDGE.sha256)
(cd macos && shasum -c SHA256SUMS)
shasum -c out/multi-zip.sha256
node --test macos/sender.test.mjs tests/*.test.mjs
PYTHONDONTWRITEBYTECODE=1 uv run --offline --python 3.14 --no-project \
  --with pytest --with pytest-asyncio --with aiohttp --with cryptography==50.0.2 \
  python -m pytest -q -p no:cacheprovider -o asyncio_default_fixture_loop_scope=function tests/test_push.py
```

## Приёмка Девопсом, не выполнялась

1. Сверить пары выше, установленную базу, наличие свежей резервной копии компонента/UI и digest + конфигурации адаптера. Согласовать окно и проверить WAN-блокировку всех путей Core и адаптера по README. Не запускать новую версию sender со старыми версиями Core/адаптера; сначала обновить их в выключенном состоянии. Старый sender не годится для обязательного `X-Dialogue-Station`.
2. По отдельному GO из фактического sender UID проверять только TLS до включения (PEM-пути заменить на согласованные):

   ```sh
   openssl s_client -connect 192.168.88.207:4120 -verify_ip 192.168.88.207 \
     -verify_return_error -CAfile "$BRIDGE_CA" </dev/null
   openssl s_client -connect ha.home.ru:443 -servername ha.home.ru -verify_hostname ha.home.ru \
     -verify_return_error -CAfile "$CORE_CA" </dev/null
   ```

   Проверить DNS → `.116`, фактический IPv4 peer `.207` в Core, отсутствие прокси и обходного WAN. Эти команды не посылают запрос проекции. Проверка записи до живого запуска — только отдельным согласованным Core-only клиентом по [двухэтапному плану](PROJECTION.md), не живым адаптером.
3. После прохождения gates включить адаптер и Core по [инструкции ключей](PROJECTION.md) и [README](README.md), затем `enabled:true` у sender. После подготовки проверенного plist с абсолютным путём к Node (оставить `RunAtLoad:false`, `KeepAlive:false`), в согласованное окно:

   ```sh
   sudo launchctl enable system/local.station-dialogue.sender
   sudo launchctl bootstrap system /Library/LaunchDaemons/local.station-dialogue.sender.plist
   sudo launchctl kickstart system/local.station-dialogue.sender
   ```

   UI: ресурс `/station_llm/dialogue-push-v1.js?v=0.4.0`, тип `module`; три карточки `type: custom:station-llm-dialogue-push`, `entry_id: <владелец станции>`, числовые `station_id: 1`, `2`, `10` и соответствующий `name`. Тест владельца: по очереди сказать разные нейтральные фразы каждой колонке; в HA-админской сессии каждая фраза видна только у своей станции после цикла. Отдельно проверить отказ неадмину и отсутствие запросов карточки по HTTP. После остановки sender снимки пропадают не позднее 25 с от последней доставки соответствующей станции. Не копировать реплики в отчёт, логи или Recorder.

## Откат в согласованное окно

```sh
sudo launchctl bootout system/local.station-dialogue.sender
sudo launchctl disable system/local.station-dialogue.sender
```

Вернуть `enabled:false`; убрать `HA_DIALOGUE_PROJECTION=1` и mount публичного ключа, восстановить сохранённые образ и конфиг адаптера. Удалить карточки/ресурс и публичный ключ Core, восстановить компонент из свежей копии. Перечитывание конфигов — только в согласованное окно. WAN-отсечение не ослаблять; агент и колонки не трогать. Исторический образ не считать свежей точкой отката.
