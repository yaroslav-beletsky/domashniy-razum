# Станция в Гостинной — полная диагностика

**IP:** 192.168.88.27  
**Дата сбора:** 2026-12-05  
**Метод:** ADB over TCP (порт 5555), shell-доступ uid=2000  
**Статус ADB:** отключён после сбора

---

## 1. Идентификация устройства

| Параметр | Значение |
|---|---|
| Модель | Yandex Station (tulip-d1) |
| Производитель | Yandex |
| Платформа | Allwinner sun50iw1p1 (H5/H6), AArch64, 4 ядра Cortex-A53 |
| CPU Features | fp, asimd, aes, pmull, sha1, sha2, crc32 |
| RAM | ~1 ГБ (1002756 kB total) |
| Android | 6.0.1 (SDK 23), build MOB30J |
| Ядро | Linux 3.10.65, SMP PREEMPT |
| Прошивка | 2.369.5.46.4778391386.20261013.52 |
| Дата сборки | Tue Oct 13 16:48:03 MSK 2026 |
| Security Patch | 2017-09-01 |
| Serial | 04007884c914281f048f |
| Build Type | userdebug |
| SELinux | permissive |
| Debuggable | 1 (да) |
| ADB Secure | 0 (без авторизации) |
| Crypto | unencrypted |
| Uptime | 3 дня 9 часов |

**Ключевой факт:** Прошивка от 13 октября 2026 — **ДО** автоматического обновления Яндекса 21–23 октября 2026, которое закрыло уязвимость eMudhra и отключило ADB. Станция **не получила патч**.

---

## 2. Сетевые интерфейсы и порты

### Сеть
- **wlan0:** 192.168.88.27/24, MAC: cc:4b:73:59:c4:f2
- Wi-Fi включён, состояние DeviceActiveState
- persistWifiState = 1 (сохранять подключение)

### Открытые порты (внешние, 0.0.0.0)

| Порт | Сервис | Описание |
|---|---|---|
| **5555** | ADB (adbd) | Android Debug Bridge, без авторизации (ro.adb.secure=0) |
| **5900** | VNC (droidvnc-ng) | Удалённый рабочий стол, полный доступ к экрану |
| **22** | Dropbear SSH | SSH-сервер, ключ ed25519 |
| **2323** | ??? | Неизвестный сервис (возможно telnet-подобный) |
| **5081** | PJSIP SIP | SIP-сервер для телефонных звонков через Алису |

### Порты на localhost (127.0.0.1)

| Порт | Сервис | Описание |
|---|---|---|
| **8443** | uniProxy | WebSocket uni.ws — мост к бэкенду Алисы |
| **9832** | fluent-bitd | Сбор и отправка логов |
| **9850** | yio_audio | Аудио-сервис |
| **9875** | aliced | Основной сервис Алисы |
| **9877** | wifid | Управление Wi-Fi |
| **9878** | authd | Аутентификация (OAuth/Yandex Passport) |
| **9880** | external | mDNS сервис Alice (_quasar._tcp) |
| **9882** | config_capability | Управление конфигурацией |
| **9884** | firstrund | HTTP 8080 — первичная настройка (точка доступа Yandex-Station) |
| **9886** | alarmd | Будильники |
| **9887** | metricad | Метрика |
| **9889** | updatesd | OTA-обновления |
| **9891** | external_commandsd | Внешние команды |
| **9892** | bluetoothd | Bluetooth |
| **9893** | videod | Видео |
| **9894** | weatherd | Погода |
| **9895** | monitord | Мониторинг системы |
| **9896** | locationd | Геолокация |
| **9897** | syncd | Синхронизация |
| **9898** | brickd | Подписка на сервисы |
| **9899** | glagold | Glagol protocol (локальное управление) |
| **9900** | mediad | Медиа-плеер |
| **9901** | volume_setd | Управление громкостью |
| **9903** | iohub_services | Hub сервисов |
| **9904** | metrica2d | Метрика v2 |
| **9905** | interfaced | Интерфейсы |
| **9906** | audioclient | Аудио-клиент |
| **9907** | notificationd | Уведомления |
| **9908** | update_health_check | Проверка здоровья обновлений |
| **9909** | do_not_disturb | Не беспокоить |
| **9910** | iohub_clients | Клиенты hub |
| **9911** | ntpd | NTP-синхронизация |
| **9912** | setupd | Настройка |
| **9913** | ble_initd | BLE инициализация |
| **9915** | rcu_buttonsd | Кнопки ПДУ |
| **9916** | rcu_voiced | Голос ПДУ |
| **9917** | networkd | Сеть |
| **9920** | mdnsd | mDNS |
| **9921** | stereo_pair | Стерео-пара |
| **9922** | volume_manager | Менеджер громкости |
| **9924** | backend | Бэкенд |
| **9925** | equalizer | Эквалайзер |
| **9926** | network_stats | Статистика сети |
| **11124** | multiroomd | Мультирум |
| **11125** | net_clock | Сетевые часы (UDP) |

---

## 3. Запущенные процессы

### Критичные процессы (root)
| PID | Процесс | Описание |
|---|---|---|
| 1117 | `/data/quasar/alicebridge-agent/agent` | **AliceBridge агент** — модифицированный мост, работает от root |
| 1909 | `/system/vendor/quasar/quasar_launcher2` | Лаунчер Quasar |
| 1910-2301 | `/system/vendor/quasar/maind` | Демоны: mediad, platformd, updatesd, telemetry, fluent-bitd |
| 2596 | `/data/opt/quasar-bridge/app/bin/quasar-bridge` | **Quasar-bridge** — мост к LiteLLM/внешним API |
| 1147 | `/data/dropbear/dropbear` | SSH-сервер Dropbear |
| 1144 | `busybox-smp` | BusyBox утилиты |

### Android-процессы
| PID | Процесс | Описание |
|---|---|---|
| 881 | `ru.yandex.quasar.app` | Основное приложение Алисы |
| 1098 | `net.christianbeier.droidvnc_ng` | VNC-сервер |
| 608 | `com.android.systemui` | System UI |
| 425 | `system_server` | Android system server |
| 168 | `zygote64` | Android zygote |
| 169 | `zygote` | Android zygote (32-bit) |

---

## 4. AliceBridge — модификации

### Что установлено
AliceBridge — набор модификаций, блокирующих OTA и добавляющих собственные сервисы:

| Файл/директория | Описание |
|---|---|
| `/data/quasar/alicebridge-agent/agent` | Агент AliceBridge (root, 1.2 MB) |
| `/data/quasar/alicebridge/` | Данные AliceBridge |
| `/data/quasar/alicebridge-backup/` | Бэкап |
| `/data/quasar/alicebridge-home-wifi/` | Домашний Wi-Fi |
| `/data/quasar/alicebridge-terminal/` | Терминал (сессия c3663f0f...) |
| `/data/quasar/alicebridge-yse/` | YSE-компонент |
| `/data/quasar/alicebridge-zsh/` | ZSH-оболочка |
| `/data/opt/quasar-bridge/` | Quasar-bridge (конфиг недоступен) |

### Блокировка OTA
```bash
# /system/vendor/quasar/device_ota_update.sh
#!/system/bin/sh
# AliceBridge Station 1 OTA disabled
printf '%s\n' 'OTA blocked by AliceBridge' >&2
exit 1
```
**Результат:** Станция не получает обновления безопасности. Прошивка от 13 октября 2026 остаётся без патчей.

### Модификация hosts
`/data/quasar/hosts.va`:
```
213.180.204.80 uniproxy.alice.yandex.net
```
Перенаправление uniProxy на конкретный IP Яндекса.

### Ключи
- `/data/quasar/private.pem` — RSA 2048 private key
- `/data/quasar/public.pem` — RSA 2048 public key
- Генерируются через `/system/vendor/quasar/gen_keys.sh` (openssl genrsa)

---

## 5. Аудио-подсистема

### Звуковые карты
| # | Имя | Описание |
|---|---|---|
| 0 | audiocodec | Основной аудиокодек |
| 1 | snddaudio1 | Digital audio 1 |
| 2 | snddaudio0 | Digital audio 0 (основной) |
| 3 | sndhdmi | HDMI аудио |
| 4 | Loopback | Loopback (5 каналов) |

### Микрофоны
- 7 каналов сырых микрофонов (raw_mic_0 — raw_mic_6)
- VQE (Voice Quality Enhancement) канал
- Loopback каналы (lb_0, lb_1)
- Beamforming: 6 каналов

### Громкость (системные настройки)
| Параметр | Значение |
|---|---|
| volume_music_speaker | 85 (из 100) |
| volume_alarm_speaker | 85 |
| volume_music | 11 |
| volume_notification | 5 |
| volume_ring | 5 |
| volume_system | 7 |
| volume_voice | 4 |
| screen_brightness | 102 |
| screen_off_timeout | 2147483647 (никогда) |

---

## 6. Bluetooth

- **Статус:** включён
- **MAC:** 22:22:D9:A4:A4:25
- **Имя:** Yandex.Station-1f048f
- **Сопряжённые устройства:** нет
- **A2DP Sink:** отключён
- **GATT:** нет активных соединений

---

## 7. Хранилище и файловая система

### Разделы
| Раздел | Точка монтирования | ФС | Режим |
|---|---|---|---|
| system | /system | ext4 | ro (read-only) |
| UDISK | /data | ext4 | rw |
| cache | /cache | ext4 | rw |
| secret | /secret | ext4 | ro |
| alog | /logger | ext4 | rw |
| bootloader | /bootloader | vfat | rw |

### Ключевые директории
| Путь | Описание |
|---|---|
| `/system/vendor/quasar/` | Бинарники и конфиги Quasar (maind, quasar_client, led_util, spotter_models, bio_lingware, ca-certificates.crt) |
| `/data/quasar/` | Данные Quasar (ключи, логи, alicebridge, токены) |
| `/data/opt/quasar-bridge/` | Quasar-bridge |
| `/data/dropbear/` | SSH-сервер Dropbear |
| `/sensors_cache/` | Временные файлы (tmpfs) |

---

## 8. Управление и возможности

### Как управлять
| Метод | Порт/путь | Доступ |
|---|---|---|
| **ADB over TCP** | 192.168.88.27:5555 | Без авторизации, shell (uid=2000) |
| **SSH (Dropbear)** | 192.168.88.27:22 | Ключ ed25519, нужен приватный ключ |
| **VNC** | 192.168.88.27:5900 | Без пароля (droidvnc-ng) |
| **Glagol protocol** | 192.168.88.27:1961 | Локальное управление (mDNS _yandexio._tcp) |
| **SIP** | 192.168.88.27:5081 | Телефонные звонки через Алису |
| **HTTP setup** | Точка доступа Yandex-Station:8080 | Первичная настройка |

### Ключ и доступ

Root-вход по SSH идёт обычным домашним ключом `~/.ssh/id_rsa_home` (RSA 4096, комментарий
`yaroslav_beletsky`, отпечаток `SHA256:Cu5LVdT+tsWqLYj3pkQm93YIkKhzxVsIr6eHUD08bPw`). Это не отдельный
«ключ для моста»: тем же ключом давно открыт root и на других колонках, например на Кабинете, а в
`~/.ssh/config` он закреплён за алиасом `Host alice-station`. Копия ключа лежит и на Mac mini. Содержимое
ключей в репозиторий не переносится.

На Гостиной ключ прописан в `/data/opt/home/.ssh/authorized_keys` (`HOME` root в dropbear) одной строкой;
sha256 файла совпадает с `~/.ssh/id_rsa_home.pub`, вход проверен 06.12.2026 и работает. Пароль root `1`
остаётся запасным путём.

Панельный ключ `secrets/ssh/id_ed25519` (ed25519, комментарий `station-llm-panel-logs`, отпечаток
`SHA256:/8DtqbKd9hRZUkubhPb+8542mpNvR7xmeAQQMSrXHrU`) — **другой**: он смонтирован в контейнер панели для
чтения лога `belch-voice` на `.23`, на `.27` не прописан и голосом не управляет.

Хрупкое место — не сам ключ, а окружение. Dropbear поднимается строкой 145 в `/system/etc/rc.local`;
своего `S98adbd` и сторожа `adbd` на `.27` нет, поэтому сетевой adb после сбоя сам не встанет (SSH при этом
переживает ребут). Лог `/data/dropbear/dropbear.log` растёт (на 06.12 — около 14 МБ). Каталог моста
`/data/opt/quasar-bridge` — `700 inet`: adb-шелл (uid 2000) не читает и не пишет `tts.override`, это умеет
только root по SSH.

### Что можно делать
- **Читать логи:** `/sensors_cache/logs/` (нужен root для /data/quasar/logs/)
- **Управлять громкостью:** через volume_setd (порт 9901) или settings
- **Управлять медиа:** через mediad (порт 9900)
- **Отправлять команды:** через glagold (порт 9899)
- **Управлять LED:** через led_util (26 MB бинарник)
- **Мониторить систему:** через monitord (порт 9895)
- **Управлять будильниками:** через alarmd (порт 9886)
- **Управлять Wi-Fi:** через wifid (порт 9877)
- **Управлять Bluetooth:** через bluetoothd (порт 9892)
- **Мультирум:** через multiroomd (порт 11124)

### Spotter-модели (распознавание wake-word)
| Тип | Путь |
|---|---|
| Activation (Алиса) | `/system/vendor/quasar/spotter_models/activation/alisa` |
| Activation (Яндекс) | `/system/vendor/quasar/spotter_models/activation/yandex` |
| Commands | `/system/vendor/quasar/spotter_models/command/` |
| Counter-activation | `/system/vendor/quasar/spotter_models/counteractivation/` |
| VAD | `/system/vendor/quasar/spotter_models/vad/` |
| Recognizer | `/system/vendor/quasar/spotter_models/spotterRecognizer/` |

### Bio-лингва (распознавание голоса)
| Компонент | Путь |
|---|---|
| Конфиг | `/system/vendor/quasar/bio_lingware/config.json` |
| Age classifier | `tflite-linear-age-classifier/` |
| Gender classifier | `tflite-linear-gender-classifier/` |
| Voice frontend | `tflite-online-ecapa-tdnn-frontend/` |

---

## 9. Конфигурация и состояние

### Где хранится конфигурация
| Файл | Описание |
|---|---|
| `/system/vendor/quasar/quasar.cfg` | Основная конфигурация (активная, 37 KB) |
| `/system/vendor/quasar/quasar-prod.cfg` | Продакшн-конфиг (60 KB) |
| `/system/vendor/quasar/quasar-dev.cfg` | Dev-конфиг (60 KB) |
| `/system/vendor/quasar/launch.json` | Конфиг лаунчера (daemon-процессы) |
| `/system/vendor/quasar/adb_options.inc` | Опции активации ADB |
| `/data/quasar/devices.json` | Информация об устройствах (permission denied) |
| `/data/quasar/gsdkTokens.json` | Токены GSDK (permission denied) |
| `/data/quasar/account_storage.dat` | Хранилище аккаунта (permission denied) |
| `/data/quasar/hosts.va` | Кастомный hosts |
| `/data/opt/quasar-bridge/config.json` | Конфиг quasar-bridge (permission denied) |

### Сетевые эндпоинты (из quasar.cfg)
| Сервис | URL |
|---|---|
| Backend | https://quasar.yandex.net |
| ARPC | https://rpc.alice.yandex.net |
| UniProxy (локальный) | ws://127.0.0.1:8443/uni.ws |
| UniProxy (внешний) | 213.180.204.80 (uniproxy.alice.yandex.net) |
| Music API | wss://ws.api.music.yandex.net/quasar/websocket |
| NTP | ru.pool.ntp.org, asia.pool.ntp.org |
| Robot Backend | scbh.yandex.net |
| Metrica | https://startup.mobile.yandex.net |
| Clickdaemon | https://clck.yandex.net/quasar_metrics/write/batch |

---

## 10. Ограничения

### Текущие ограничения
1. **Shell uid=2000** — нет root-доступа через ADB (хотя ro.debuggable=1, файлы /data/quasar/* защищены)
2. **/system read-only** — нельзя менять системные файлы без remount
3. **Некоторые директории защищены** — /data/quasar/* (root:root, 700), /data/opt/quasar-bridge/*
4. **SELinux permissive** — не блокирует, но логирует
5. **OTA заблокирован** — AliceBridge блокирует обновления
6. **1 ГБ RAM** — ограниченные ресурсы для тяжёлых моделей
7. **Android 6.0.1** — старая версия, ограниченные API

### Лимиты платформы Яндекс Диалогов (для справки)
- Ответ: ~4.5 секунды
- Длина ответа: ~1024 символа
- Нужен публичный HTTPS webhook

---

## 11. Безопасность — наблюдения

### Открытые векторы атаки
1. **ADB без авторизации** (ro.adb.secure=0) — любой в локальной сети может подключиться
2. **VNC без пароля** (порт 5900) — полный доступ к экрану
3. **SSH Dropbear** (порт 22) — нужен ключ, но сервис открыт
4. **OTA заблокирован** — станция не получает патчи безопасности
5. **SELinux permissive** — нет принудительного контроля доступа
6. **Debuggable = 1** — отладочный режим включён
7. **Старый security patch** (2017-09-01) — множество известных уязвимостей не закрыты

### Что утекает в логи/метрику
- Полная телеметрия отправляется на clck.yandex.net
- Логи всех демонов через fluent-bit
- Minidump-файлы при крешах
- Аудио-статистика, распознанные фразы, метрики использования

---

## 12. Интеграция с LiteLLM

### Текущий путь
- **quasar-bridge** (PID 2596) — мост между Quasar и внешними API
- **alicebridge-agent** (PID 1117) — агент AliceBridge, работает от root
- UniProxy на 127.0.0.1:8443 — локальный WebSocket-мост к бэкенду

### Возможные пути интеграции
1. **Через quasar-bridge** — если он уже настроен на LiteLLM
2. **Через alicebridge-agent** — если агент маршрутизирует запросы
3. **Через приватный навык Диалогов** — стандартный путь (webhook → LiteLLM)
4. **Через belch-voice** — отдельный стек (Wyoming → Whisper → LLM → Piper TTS)

---

*Собрано через ADB over TCP, только чтение. Настройки станции не изменены. ADB отключён после сбора.*
