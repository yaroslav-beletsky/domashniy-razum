# Алгоритм получения ADB root на колонках Яндекс Станции

> Дата: 2026-12-01. Источник: анализ кода стенда `~/lite-kit/scripts/equasar_server.py`,
> прошивочных конфигов `quasar.cfg` (yandexmini_2, yandexmidi, yandexstation 2.332),
> скриптов `activate_adb.sh` / `adb_options.inc`, документации `how-we-took-over.md`,
> `how-to-root-midi.md`, `KB.md`, `sync-adb.md`, `glagol-protocol-recon.md`.

---

## 1. Единый механизм активации ADB (все Buildroot-колонки)

Прошивка **не** запускает `adbd` безусловно. Цепочка при загрузке:

```
init → /etc/init.d/rcS → S99quasar → onboot.sh start
  → activate_adb.sh check
    → если есть хотя бы один маркер → activate (--network если есть MARKER_NETWORK)
      → start-stop-daemon -S -b -x adbd  (сетевой ADB, порт 5555, uid=0)
      ИЛИ /usr/bin/adb.sh start          (USB ADB)
```

### Маркеры (жёстко в `adb_options.inc`)

| Переменная | Путь | Смысл |
|---|---|---|
| `MARKER_QUASMODROM` | `/data/quasar/activate_adb_quasmodrom` | «включить ADB по конфигу» |
| `MARKER_NETWORK` | `/data/quasar/activate_network_adb` | «ADB по сети, а не по USB» |
| `MARKER_SOUND` | `/data/quasar/activate_adb_sound` | активация звуковой командой |
| `MARKER_GLAGOL` | `/data/quasar/activate_adb_glagol` | активация через glagol |

### Как маркеры создаются

При `activate_adb.sh --quasmodrom activate --network`:
1. `touch /data/quasar/activate_adb_quasmodrom`
2. `touch /data/quasar/activate_network_adb`
3. `start-stop-daemon -S -b -x adbd` (потому что `--network=true`)

`adbd` слушает TCP **5555** и работает от **root** (`adb shell id` → `uid=0`).

### Как маркеры удаляются

При `activate_adb.sh --quasmodrom deactivate`:
1. `rm /data/quasar/activate_network_adb`
2. `rm /data/quasar/activate_adb_quasmodrom`
3. `start-stop-daemon -K -b -x adbd`

Эту команду вызывает `maind`, когда облачный конфиг приходит **без** `adbd`.

---

## 2. Sync-инъекция: как стенд вписывает `adbd`

Сервер стенда (`equasar_server.py`) на `GET /get_sync_info` отдаёт JSON, в который
вписывает `adbd` во все ветки, которые читают разные прошивки:

```json
{
  "config": {
    "system_config": { "adbd": { "remoteActivation": true, "network": true, "fullDurationMs": 31536000000 } },
    "device_config": { "adbd": { ... } },
    "adbd": { ... }
  },
  "adbd": { ... }
}
```

Колонка парсит ответ, `AdbService` выполняет команды из `quasar.cfg`:
- `quasmodromActivateCmd` → `activate_adb.sh --quasmodrom activate`
- если `network=true` → `quasmodromNetworkActivateCmd` (если есть) ИЛИ `--network` флаг

---

## 3. Успешный кейс: Mini (.79) и Midi (.48)

### Платформы
- **Mini**: `yandexmini_2`, прошивка `0.369.1.46...`, Buildroot
- **Midi**: `yandexmidi`, прошивка `0.332.1.0...`, Buildroot

### quasar.cfg — секция `adbd`

```json
"adbd": {
  "allDeactivateCmd": "${QUASAR}/activate_adb.sh --all deactivate",
  "quasmodromActivateCmd": "${QUASAR}/activate_adb.sh --quasmodrom activate",
  "quasmodromDeactivateCmd": "${QUASAR}/activate_adb.sh --quasmodrom deactivate",
  "quasmodromNetworkActivateCmd": "${QUASAR}/activate_adb.sh --quasmodrom activate --network"
}
```

**Ключевой факт:** есть `quasmodromNetworkActivateCmd`.

### Алгоритм (по шагам)

1. **Физический сброс** колонки → заводская прошивка (чистый `/data`)
2. **Привязка** в приложении с Wi-Fi, DNS которого ведёт на стенд
3. Колонка делает `POST /register` → стенд отвечает 200
4. Колонка делает `GET /check_updates` → стенд отдаёт манифест на нужную версию
5. Колонка скачивает OTA-образ, ставит, ребутится
6. После ребута колонка делает `GET /get_sync_info` → стенд вписывает:
   ```json
   "adbd": {"remoteActivation": true, "network": true, "fullDurationMs": 31536000000}
   ```
7. `AdbService` на колонке:
   - Видит `remoteActivation=true` → выполняет `quasmodromActivateCmd`
   - Видит `network=true` → выполняет `quasmodromNetworkActivateCmd`
   - `activate_adb.sh --quasmodrom activate --network` создаёт оба маркера и запускает `adbd`
8. `adb connect <ip>:5555` → `adb shell id` → `uid=0(root)`

### Закрепление (переживает ребут)

1. **noupdate** — `yandex-noupdate.sh` (OTA заблокирована подменой ключа проверки)
2. **Маркеры ADB** — `touch` + `chattr +i` на оба файла
3. **S98adbd** — `/etc/init.d/S98adbd`: блок DoH (4x iptables REJECT), `touch` маркеров,
   автозапуск `adbd` если не запущен, запуск `adbd-watchdog.sh`
4. **Патч quasar.cfg** — `patch-quasar-cfg-adbd.sh`: `allDeactivateCmd` и
   `quasmodromDeactivateCmd` → `/bin/true` (deactivate становится no-op)
5. **Мост** — `quasar-bridge` на `127.0.0.1:8443`, uniproxy → локальная модель

---

## 4. Проблемный кейс: Станция 2018 (.27)

### Платформа
- **Станция 2018**: `yandexstation` (YNDX-0001), прошивка `2.332.5.5`, **Android 6.0.1**
- device_id: `04007884c914281f048f`
- Ядро: Linux, но ОС — Android (не Buildroot!)

### quasar.cfg — секция `adbd` (из распакованной прошивки 2.332)

```json
"adbd": {
  "allDeactivateCmd": "${QUASAR}/activate_adb.sh --all deactivate",
  "quasmodromActivateCmd": "${QUASAR}/activate_adb.sh --quasmodrom activate",
  "quasmodromDeactivateCmd": "${QUASAR}/activate_adb.sh --quasmodrom deactivate"
}
```

**Ключевое отличие:** НЕТ `quasmodromNetworkActivateCmd`.

### Почему sync-инъекция не работает

**Проблема 1: Нет network-команды.**
При `network=true` AdbService ищет `quasmodromNetworkActivateCmd` — его нет.
Результат: пустая команда, `adbd` не поднимается по сети.

**Проблема 2: Guard в `activate_adb.sh`.**
В прошивочном `activate_adb.sh` Станции 2018 есть guard:
```sh
getprop persist.sys.usb.config | grep adb > /dev/null && exit 0
```
Если `persist.sys.usb.config` уже содержит `adb` (осталось от прошлых попыток),
скрипт выходит ДО того, как пропишет `service.adb.tcp.port=5555` и запустит `adbd`.

**Проблема 3: Android vs Buildroot.**
На Android `adbd` управляется через `Settings.Global.ADB_ENABLED` и
`persist.sys.usb.config`, а не через `start-stop-daemon`. Механизм `adb_options.inc`
и `activate_adb.sh` на Android работает иначе — через `setprop`.

### Что сервер стенда уже пытается делать

Сервер определяет Станцию 2018 по:
- `device_id == "04007884c914281f048f"` (STATION_ADB_RESTART_ID)
- `platform == "yandexstation"` (STATION_ADB_RESTART_PLATFORMS)
- Версия начинается с `"2."` → `platform_from_version()` → `"yandexstation"`

Для неё сервер отдаёт `adbd` не объектом, а **последовательностью патчей**:
```json
"adbd": [
  ["remoteActivation", false],
  ["network", false],
  ["fullDurationMs", 31536000000],
  ["remoteActivation", true]
]
```

Идея: сначала `remoteActivation=false` → AdbService выполняет безусловную
деактивацию (снимает `persist.sys.usb.config`, убивает adbd). Затем
`remoteActivation=true` → guard проходит (prop уже `none`), скрипт пишет
`service.adb.tcp.port=5555` и поднимает adbd.

**Но это не работает на практике.** Порт 5555 не открывается.

### Почему off→on не срабатывает (гипотезы)

1. **Configuration Patch парсер на Android может не поддерживать список патчей.**
   Механизм `configuration_patch` (`patch_dir: ${DATA}/quasar_patches`) на Android
   может обрабатывать только одиночные значения, не массивы `[[key, value], ...]`.
   Если парсер видит массив вместо объекта — он его игнорирует или применяет
   только последнее значение.

2. **AdbService на Android может игнорировать sequence-формат.**
   На Buildroot-колонках `AdbService` — часть quasar-стека, которая читает
   `quasar.cfg` и выполняет команды. На Android AdbService может быть
   системным сервисом, который не поддерживает sequence-патчи.

3. **`network=false` может быть проблемой.**
   Для `yandexstation` сервер ставит `network=false` (нет `quasmodromNetworkActivateCmd`).
   Но `activate_adb.sh --quasmodrom activate` БЕЗ `--network` вызывает
   `/usr/bin/adb.sh start` (USB ADB), а не `start-stop-daemon ... adbd` (сетевой).
   На Android `/usr/bin/adb.sh` может работать иначе или отсутствовать.

4. **`/usr/bin/adb.sh` на Android.**
   На Buildroot `/usr/bin/adb.sh` — скрипт, который делает `setprop service.adb.tcp.port=5555`
   и запускает `adbd`. На Android 6.0.1 этот скрипт может быть другим или
   требовать других условий (например, `ro.debuggable=1`).

---

## 5. Сравнительная таблица

| Параметр | Mini (.79) | Midi (.48) | Станция 2018 (.27) |
|---|---|---|---|
| Платформа | `yandexmini_2` | `yandexmidi` | `yandexstation` |
| ОС | Buildroot | Buildroot | **Android 6.0.1** |
| Прошивка | 0.369.1.46 | 0.332.1.0 | **2.332.5.5** |
| `quasmodromNetworkActivateCmd` | есть | есть | **НЕТ** |
| Guard `persist.sys.usb.config` | нет | нет | **ЕСТЬ** |
| `adbd` как объект в sync | работает | работает | не работает |
| `adbd` как sequence (off→on) | N/A | N/A | **не работает** |
| `network=true` в sync | поднимает :5555 | поднимает :5555 | пустая команда |
| `network=false` в sync | N/A | N/A | USB mode, не сеть |

---

## 6. План действий для Станции 2018

### Шаг 1: Диагностика — что реально происходит

На колонке (если есть любой доступ, хотя бы через USB ADB или временный):

```sh
# Проверить, есть ли /usr/bin/adb.sh
ls -la /usr/bin/adb.sh
cat /usr/bin/adb.sh

# Проверить свойства
getprop persist.sys.usb.config
getprop service.adb.tcp.port
getprop ro.debuggable
getprop sys.usb.config

# Проверить, слушает ли что-то 5555
netstat -tlnp | grep 5555

# Проверить логи
logcat -s AdbService *:S
cat /data/quasar/quasar_adb.log 2>/dev/null
cat /data/quasar/data/daemons_logs/maind.log 2>/dev/null | grep -i adb
```

### Шаг 2: Проверить, обрабатывает ли Android sequence-патчи

В логе `maind.log` после sync искать:
- `configuration_patch` — применялись ли патчи
- `AdbService` — что делал с adbd
- `quasmodromActivateCmd` / `quasmodromDeactivateCmd` — выполнялись ли

Если sequence не парсится — попробовать отдать `adbd` как объект с `network=false`:
```json
"adbd": {"remoteActivation": true, "network": false, "fullDurationMs": 31536000000}
```
И проверить, вызывается ли `/usr/bin/adb.sh start`.

### Шаг 3: Альтернативный путь — через `com.yandex.tv.services.platform`

На Android-колонках (как Макс) ADB включается через TV-платформу:
```json
"com.yandex.tv.services.platform": {
  "adbEnabled": true,
  "developmentSettingsEnabled": true
}
```

Проверить, есть ли на Станции 2018 приложение `com.yandex.tv.services.platform`:
```sh
pm list packages | grep tv.services
```

Если есть — добавить этот ключ в sync-ответ стенда (сервер уже умеет это делать
через `_inject_tv_platform()`).

### Шаг 4: Прямая правка `persist.sys.usb.config`

Если есть USB ADB или другой доступ:
```sh
setprop persist.sys.usb.config none
setprop service.adb.tcp.port 5555
setprop sys.usb.config adb
start adbd
```

Затем закрепить через `settings put global adb_enabled 1`.

### Шаг 5: Модификация стенда

Если sequence не работает, попробовать в `equasar_server.py`:
1. Для `yandexstation` отдавать `adbd` как объект (не sequence) с `network=false`
2. Добавить `com.yandex.tv.services.platform` с `adbEnabled: true`
3. Проверить, есть ли на Станции 2018 свой механизм TV-платформы

### Шаг 6: Закрепление (если ADB удалось открыть)

Те же три слоя, что для Mini/Midi:
1. `chattr +i` на маркеры
2. Патч `quasar.cfg` (deactivate → `/bin/true`)
3. `S98adbd` + DoH-блок + watchdog

Но с учётом Android: маркеры могут быть в другом месте,
`chattr` может работать иначе, init-скрипты — через `init.rc`.

---

## 7. Ключевые файлы для изучения

| Файл | Где | Зачем |
|---|---|---|
| `activate_adb.sh` | Прошивка (распакованный OTA) | Точный алгоритм активации, guard |
| `adb_options.inc` | `station-setup/` и прошивка | Пути маркеров, логика check/activate/deactivate |
| `quasar.cfg` | Прошивка (распакованный OTA) | Секция `adbd`, наличие/отсутствие network-команды |
| `/usr/bin/adb.sh` | Прошивка (распакованный OTA) | Что делает при USB vs network ADB |
| `equasar_server.py` | `~/lite-kit/scripts/` | Как сервер формирует sync-ответ |
| `maind.log` | На колонке `/data/quasar/data/daemons_logs/` | Что делает AdbService при sync |
| `quasar_adb.log` | На колонке `/data/quasar/` | Журнал активации/deактивации ADB |

---

## 8. Резюме

**Mini и Midi** получили root через sync-инъекцию, потому что:
- Buildroot-прошивка, `activate_adb.sh` работает предсказуемо
- Есть `quasmodromNetworkActivateCmd` в `quasar.cfg`
- Нет guard'а на `persist.sys.usb.config`

**Станция 2018** не открывается, потому что:
- **Android**, а не Buildroot — другой механизм управления ADB
- **Нет** `quasmodromNetworkActivateCmd` в `quasar.cfg`
- **Есть** guard `getprop persist.sys.usb.config | grep adb && exit 0`
- Sequence-патчи (off→on) могут не парситься Android-версией AdbService

**Наиболее вероятный путь:** через `com.yandex.tv.services.platform` (как на Максе)
или через прямую правку Android-свойств (`setprop persist.sys.usb.config`,
`settings put global adb_enabled 1`), но для этого нужен хотя бы временный доступ
(USB ADB, recovery, или другой вектор).
