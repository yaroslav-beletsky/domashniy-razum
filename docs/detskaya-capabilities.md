# Станция в Детской — полная диагностика

**Дата:** 2026-12-05
**IP:** 192.168.88.79
**ADB:** 192.168.88.79:5555 (уже подключена, статус `device`)
**Хостнейм:** `yandex-mini2-0E8K`

---

## 1. Идентификация устройства

| Параметр | Значение |
|---|---|
| Модель | Яндекс Станция Мини 2 (yandexmini_2) |
| Устройство | yandex-mini2-0E8K |
| Производитель | Yandex |
| CPU | ARM64 (Cortex-A53, 4 ядра, part 0xd03) |
| ОС | Buildroot 2020.02.1 (не Android!) |
| Ядро | Linux 4.9.68, SMP PREEMPT, aarch64 |
| Дата сборки ядра | Tue Oct 13 15:26:40 MSK 2026 |
| Версия ПО | 0.369.1.46.4778262943.20261013.299 |
| BUILD_ID | 4778262943 |
| BUILD_TYPE | user |

**Важно:** Это Buildroot Linux, а не Android. Команды `getprop`, `pm list packages`, `dumpsys`, `settings` — отсутствуют. Это меняет подход к диагностике.

---

## 2. Память и хранилище

### ОЗУ
- **Всего:** 244 MB (243996 KB)
- **Используется:** 130 MB
- **Свободно:** 48 MB
- **Swap:** отсутствует

### Flash (MTD-разделы)
| Раздел | Размер | Назначение |
|---|---|---|
| mtd0: bootloader | 2 MB | Загрузчик |
| mtd1: tpl | 2 MB | TPL (pre-boot) |
| mtd2: boot | 10 MB | Ядро + initramfs |
| mtd3: system | 80 MB | Система (UBI ubi0:rootfs, 64.8 MB, 83% заполнено) |
| mtd4: nv | 1 MB | NVRAM (TEE, 1 MB) |
| mtd5: bkupgrade | 105 MB | OTA-обновления (UBI ubi1_0, 87.5 MB, 76% заполнено) |
| mtd6: recovery | 50 MB | Recovery |

### Точки монтирования
| Файловая система | Размер | Использовано | Точка |
|---|---|---|---|
| ubi0:rootfs | 64.8 MB | 53.9 MB | / |
| /dev/ubi1_0 | 87.5 MB | 62.8 MB | /bkupgrade |
| tmpfs | 119.1 MB | — | /tmp, /dev/shm, /run |
| /dev/mtdblock4 | 1 MB | 17 KB | /tee |

---

## 3. Сеть

| Интерфейс | IP | MAC |
|---|---|---|
| wlan0 | 192.168.88.79/24 | b8:87:6e:a6:96:18 |
| lo | 127.0.0.1 | — |

**Wi-Fi сеть:** подключена к `WiFi-Beletsky-3` и `ByeMilka80290787` (хранится в `/data/quasar/data/wifi.dat`)

### Открытые порты (listening)
| Порт | Привязка | Сервис |
|---|---|---|
| 5555 | 0.0.0.0 | **adbd** (сетевой ADB — кастомный init-скрипт) |
| 7447 | 0.0.0.0 | Bluetooth (bluealsa?) |
| 5081 | 0.0.0.0 | SIP (phone_calls, PJSIP) |
| 1961 | :: | glagold (YandexIOReceiver, mDNS _yandexio._tcp) |
| 8443 | 127.0.0.1 | **quasar-bridge** (LLM-шлюз) |
| 9875 | 127.0.0.1 | aliced (голосовой диалог) |
| 9877 | 127.0.0.1 | wifid |
| 9878 | 127.0.0.1 | authd |
| 9882 | 127.0.0.1 | config_capability |
| 9884 | 127.0.0.1 | firstrund |
| 9887 | 127.0.0.1 | metricad |
| 9891 | 127.0.0.1 | external_commandsd |
| 9895 | 127.0.0.1 | monitord |
| 9898 | 127.0.0.1 | brickd |
| 9899 | 127.0.0.1 | glagold |
| 9900 | 127.0.0.1 | mediad |
| 9903 | 127.0.0.1 | iohub_services |
| 9906 | 127.0.0.1 | audioclient |
| 9907 | 127.0.0.1 | notificationd |
| 9908 | 127.0.0.1 | update_health_check |
| 9910 | 127.0.0.1 | iohub_clients |
| 9911 | 127.0.0.1 | ntpd |
| 9912 | 127.0.0.1 | setupd |
| 9913 | 127.0.0.1 | ble_initd |
| 9917 | 127.0.0.1 | networkd |
| 9921 | 127.0.0.1 | stereo_pair |
| 9922 | 127.0.0.1 | volume_manager |
| 9923 | 127.0.0.1 | spectrogram_animation |
| 9924 | 127.0.0.1 | backend |
| 9926 | 127.0.0.1 | network_stats |
| 11124 | 127.0.0.1 | multiroomd |
| 42521 | ::: | Bluetooth (ephemeral) |

---

## 4. Аудио

### ALSA
- **Звуковая карта:** AML-AUGESOUND (Amlogic Augesound)
- **Устройства:** controlC0, pcmC0D0c (capture), pcmC0D0p (playback), pcmC0D1c (capture), timer
- **Микрофоны:** 4 канала PDM (raw_mic_0..3)
- **Динамики:** 2 канала (SPK Ch1, Ch2)
- **VQE:** обработка голоса (yandexmini_2 preset), модель в `/system/vendor/quasar/vqe_models/noise_reducer`

### Управление громкостью
- **hardvold:** `/etc/hardvold_es_sy.config` — MasterHW Playback Volume (0–255)
- **Кривая громкости:** 11 уровней (22.8 — 69.5 dB)
- **Smart Volume:** включён, динамическая подстройка по SPL
- **Команда:** `/system/vendor/quasar/set_volume.sh`

### Аудиоканалы (audiosender)
- raw_mic_0..3, raw_spk_0..1, vqe_0, vqe_bnr
- Spotter слушает канал `vqe_0`

---

## 5. LED-индикаторы

### Кольцо (18 LED)
| Цвет | Позиции |
|---|---|
| red | ring1..ring6 |
| green | ring1..ring6 |
| blue | ring1..ring6 |

- **Путь:** `/sys/class/leds/mini2:{color}:ring{N}/brightness`
- **Конфиги:** `/system/vendor/quasar/ledconfigs/blue.json`, `red.json`
- **Утилита:** `/system/vendor/quasar/led_util`, `/system/vendor/quasar/clock_led_util`
- **Часы:** 7-сегментный дисплей (32 LED total, включая clock)

---

## 6. Bluetooth

| Параметр | Значение |
|---|---|
| Bluetooth-чип | Spreadtrum (SDIO, `sprdwl`) |
| HCI | `/dev/ttyBT0`, `hciattach_sprd` |
| bluetoothd | PID 1357, `-d` (debug mode) |
| bluealsa | A2DP sink/source + HFP-AG, SBC quality |
| bluealsa-aplay | PID 1346 |
| Just-Works Agent | PID 1351 |
| Известные устройства | `/data/quasar/data/bt_known_devices.dat` (2 байта — пусто) |
| Имя при спаривании | "Yandex Station Mini 2 " |

---

## 7. Quasar (основное ПО Алисы)

### Процессы
| Процесс | PID | Описание |
|---|---|---|
| quasar_launcher2 | 1697 | Лаунчер демонов |
| maind --platformd | 1771 | Основной демон (кнопки, LED, backend, Алиса) |
| maind --telemetry | 1699 | Телеметрия |
| maind --fluent-bitd | 1700 | Логирование (Fluent Bit) |
| maind --mediad | 1972 | Медиа-плеер (Яндекс Музыка) |
| quasar-bridge | 1390 | **LLM-шлюз (кастомный)** |
| quasar_client | — | Клиент (не запущен отдельно) |

### Конфигурация
- **Главный конфиг:** `/system/vendor/quasar/quasar.cfg` (JSON, ~30 KB)
- **Launch:** `/system/vendor/quasar/launch.json`
- **Бэкенд:** `https://quasar.yandex.net`
- **UniProxy:** `ws://127.0.0.1:8443/uni.ws` (локальный, через quasar-bridge)
- **ARPC:** `https://rpc.alice.yandex.net`

### Spotter (распознавание ключевых слов)
- **Модели:** `/system/vendor/quasar/spotter_models/`
  - `activation/alisa` — «Алиса»
  - `activation/yandex` — «Яндекс»
  - `activation/yasmina` — «Yasmina» (арабский)
  - `command` — команды
  - `counteractivation` — анти-срабатывание
  - `vad` — voice activity detection
- **Канал:** vqe_0, модель: `activation/alisa`

### Биолингва (распознавание голоса)
- `/system/vendor/quasar/bio_lingware/`
- age classifier, gender classifier, ecapa-tdnn frontend

---

## 8. Quasar-Bridge (кастомный LLM-шлюз)

**Это ключевой компонент station-llm!**

### Расположение
- **Данные:** `/bkupgrade/data/opt/quasar-bridge/`
- **Бинарник:** `/bkupgrade/data/opt/quasar-bridge/app/bin/quasar-bridge`
- **Конфиг:** `/bkupgrade/data/opt/quasar-bridge/config.json`
- **Окружение:** `/bkupgrade/data/opt/quasar-bridge/runtime.env`
- **Лог:** `/bkupgrade/data/opt/quasar-bridge/service.log`
- **PID:** `/bkupgrade/data/opt/quasar-bridge/bridge.pid`

### Текущая конфигурация (runtime.env)
```
QUASAR_MODE="hybrid"
QUASAR_LLM_API="chat_completions"
QUASAR_LLM_BASE_URL="http://192.168.88.207:4100/v1"
QUASAR_LLM_MODEL="agent:home"
```

### config.json (ключевые поля)
- **listen:** `127.0.0.1:8443`
- **upstream:** `wss://uniproxy.alice.yandex.net/uni.ws`
- **mode:** `hybrid`
- **allowed_ips:** только `127.0.0.1`, `::1`
- **conversation_log:** отключён
- **assistant_tools:** отключены
- **dialogue_context:** включён, TTL 300 с, макс 6 ходов
- **routing:** default_route = `llm`

### Режим работы (hybrid)
- Запросы идут через UniProxy к Яндексу
- quasar-bridge на 8443 проксирует uni.ws
- LLM-запросы маршрутизируются на `http://192.168.88.207:4100/v1` (Mac mini)

### История изменений LLM_BASE_URL
| Файл | URL |
|---|---|
| runtime.env (текущий) | `http://192.168.88.207:4100/v1` |
| runtime.env.bak-mini-207 | `http://192.168.88.207:4100/v1` |
| runtime.env.bak-pre207 | `http://192.168.88.23:4100/v1` (старый сервер) |
| runtime.env.pre-max | `http://192.168.88.207:4100/v1` |

---

## 9. ADB — как включён

### Кастомный init-скрипт: `/etc/init.d/S98adbd`
- **Автор:** station-llm (комментарий: "persistent network ADB + DoH block + watchdog")
- **Функции:**
  1. Блокирует DoH (1.1.1.1, 1.0.0.1, 8.8.8.8, 8.8.4.4) через iptables
  2. Создаёт маркер-файлы: `/data/quasar/activate_network_adb`, `/data/quasar/activate_adb_quasmodrom`
  3. Запускает `/usr/bin/adbd`
  4. **Watchdog:** каждые 30 секунд проверяет и перезапускает adbd, если упал

### Маркеры активации ADB
| Файл | Назначение |
|---|---|
| `/data/quasar/activate_network_adb` | Сетевой ADB (TCP 5555) |
| `/data/quasar/activate_adb_quasmodrom` | ADB через конфиг quasmodrom |
| `/data/quasar/activate_adb_sound` | ADB через звуковую команду |
| `/data/quasar/activate_adb_glagol` | ADB через glagol |

### Штатный механизм: `/system/vendor/quasar/activate_adb.sh`
- Принимает `--sound`, `--quasmodrom`, `--glagol`, `--all` + `--network` + `activate|deactivate|check`
- Создаёт/удаляет маркер-файлы
- Лог: `/data/quasar/quasar_adb.log`

### Встроенные «секретные команды» (setupd, secretMsgList)
Станция реагирует на хешированные команды через настройку. Среди них:
- `${QUASAR}/activate_adb.sh --sound activate` (hash: `ee144fa...`)
- `${QUASAR}/activate_aux_as_usb.sh activate/deactivate`
- `fw_setenv factory_mode 0/1/2`
- `clock_leds_test`, `qc_leds_test`, `qc_sweep_tone`
- `qc_bt_discoverable_on`
- `qc_send_version_to_backend`

---

## 10. Безопасность и секреты

### Ключи и токены (НЕ ПЕЧАТАТЬ ЗНАЧЕНИЯ)
| Где | Что |
|---|---|
| `runtime.env` | `QUASAR_LLM_API_KEY` — ключ для LLM-шлюза |
| `quasar.cfg` → `authd` | `authTokenClientId`, `authTokenClientSecret`, `xTokenClientId`, `xTokenClientSecret` |
| `quasar.cfg` → `aliced` | `apiKey` |
| `quasar.cfg` → `teleme3d` | `apiKey` |
| `/data/quasar/data/wifi.dat` | SSID и пароли Wi-Fi (бинарный формат) |

### Что утекает
- **API-ключи LLM** хранятся в plaintext в `runtime.env` (несколько бэкапов с разными ключами)
- **OAuth-секреты Яндекса** в `quasar.cfg` (clientId/clientSecret для authd)
- **Wi-Fi пароли** в `/data/quasar/data/wifi.dat`
- **gsdkTokens.json** — отсутствует (токены не кэшированы локально)

---

## 11. Другие станции в сети (ADB)

| IP | Хостнейм | Ядро | ОС |
|---|---|---|---|
| 192.168.88.27:5555 | localhost | 3.10.65 (Oct 13 2026) | Buildroot (старое ядро) |
| 192.168.88.48:5555 | Yandex-Station-gen2 | 4.9.68 (Jan 23 2026) | Buildroot 2020.02.1 |
| 192.168.88.79:5555 | yandex-mini2-0E8K | 4.9.68 (Oct 13 2026) | Buildroot 2020.02.1 |

Также подключены локальные ADB-устройства (эмуляторы?):
- 127.0.0.1:15548
- 127.0.0.1:15579

---

## 12. Управление — как что менять

### Громкость
```
# Через ALSA
amixer cset name='MasterHW Playback Volume' 128  # 0-255
amixer cset name='Master Playback Volume' 80     # 0-100

# Через скрипт
/system/vendor/quasar/set_volume.sh <percent>
```

### LED
```
echo 255 > /sys/class/leds/mini2:blue:ring1/brightness
echo 0 > /sys/class/leds/mini2:blue:ring1/brightness
```

### Перезагрузка
```
/system/vendor/quasar/reboot.sh
# или
reboot
```

### Wi-Fi
```
# Данные хранятся в /data/quasar/data/wifi.dat (бинарный)
# Настройка через firstrund (порт 9884) или BLE
```

### Bluetooth
```
# Включить discoverable: qc_bt_discoverable_on (через secretMsgList)
# bluealsa: /usr/bin/bluealsa -p a2dp-sink -p a2dp-source -p hfp-ag
```

---

## 13. Ограничения

1. **Не Android** — нет `getprop`, `pm`, `dumpsys`, `settings`, `am`, `content`
2. **BusyBox** — ограниченный набор утилит (нет `ss`, `lsof`, `strace`, `gdb`)
3. **Нет rootfs write** — `/` смонтирован как ubifs read-only (частично)
4. **244 MB RAM** — мало для тяжёлых моделей, всё оптимизировано
5. **Нет swap** — вся нагрузка на RAM
6. **quasar-bridge** слушает только на 127.0.0.1 — нужен проброс для внешнего доступа
7. **hybrid mode** — запросы всё ещё идут через Яндекс UniProxy, LLM только для части сценариев

---

## 14. Где хранится состояние

| Данные | Путь |
|---|---|
| Конфиг Quasar | `/system/vendor/quasar/quasar.cfg` |
| Данные Quasar | `/data/quasar/data/` |
| Логи демонов | `/data/quasar/daemons_logs/` |
| Логи launcher | `/data/quasar/launcher2.log` |
| Wi-Fi | `/data/quasar/data/wifi.dat` |
| BT устройства | `/data/quasar/data/bt_known_devices.dat` |
| Alarm | `/data/quasar/alarms.dat` |
| Quasar-Bridge | `/bkupgrade/data/opt/quasar-bridge/` |
| OTA обновления | `/bkupgrade/` |
| TEE | `/tee/`, `/dev/keymaster_svc` |
| Временные | `/tmp/` (очищается при перезагрузке) |
