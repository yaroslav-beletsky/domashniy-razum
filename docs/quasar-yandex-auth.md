# quasar.yandex.net: рабочая авторизация и ручки станции (recon 2026-11-15)

Итог живых проверок с мака (read-only). Токены не печатаются, замаскированы.

## Главное: схема авторизации

Реальный бэкенд `quasar.yandex.net` принимает **`Authorization: OAuth <token>`**,
а НЕ `Bearer`.

- `Bearer` → `403 {"status":"error","message":"NO_VALID_AUTH_INFO"}`
- `OAuth` → `200`

`Bearer` «работал» только через локальный стенд `.23` из-за кэша ответов —
на прямом хосте он невалиден. Стенд `.23` перехватывает `quasar.yandex.net`
по DNS; при работе напрямую:

```
--resolve quasar.yandex.net:443:213.180.193.230   # DnsFallbackMap из quasar.cfg
```

## Какой токен открывает ручки

- Путь: `/data/quasar/account_storage.dat` (на станции, root)
- Формат: protobuf. Поля:
  - field 2 → `xtoken` (y0__, 51 симв.)
  - field 3 → **`authToken` (y0__, 59 симв.) — рабочий OAuth-токен аккаунта**
  - field 4 → device `xToken` (`2:AAA:…:…:…`, 128 симв.)
- Тип рабочего токена: OAuth-токен аккаунта (uid `250486135`).

`account_storage.dat` — источник. Рабочий `authToken` = 59-символьный y0__.

## Подтверждённые рабочие GET-ручки (OAuth, 200)

```
GET https://quasar.yandex.net/glagol/device_list            # 11 Яндекс-устройств
GET https://quasar.yandex.net/get_user_details
GET https://quasar.yandex.net/get_sync_info
GET https://quasar.yandex.net/glagol/family_device_list?device_id=...
GET https://quasar.yandex.net/glagol/token?device_id=...&platform=...   # JWT под устройство
GET https://quasar.yandex.net/push_subscribe?device_id=...
GET https://quasar.yandex.net/glagol/check_token
GET https://quasar.yandex.net/glagol/v2.0/check_token
```

`device_list` (и `family_device_list`) отдаёт ТОЛЬКО Яндекс-железо
(колонки/модуль/хаб saturn/ТВ/приложения). Zigbee-устройств Умного дома там нет.

## Control-ручки станции (из maind)

В бинаре `maind` зашиты строки:
`/set_device_capability`, `/set_device_state?device_id=`,
`/update_device_state?device_id=` — все на `quasar.yandex.net`.

Живые пробы с мака (наш OAuth-токен):

- `POST /update_device_state?device_id=…&platform=…&field=networkInfo&send_push`
  → `200 {"status":"ok"}` — работает.
- `GET /glagol/token?device_id=…&platform=…` → `200`, отдаёт per-device JWT
  (aud=glagol) — этим можно разговаривать с glagol-протоколом устройства.
- `POST /set_device_state?device_id=…,platform=…` → `422 Invalid request data`
  (нужно особое тело; формат не дожат).
- `POST /set_device_capability` — protobuf-тело, заголовок `x-yaquasardeviceid`,
  подпись `X-Quasar-Signature` (SigV4-подобная) + `X-Quasar-Signature-Version`.
  Без правильного тела → `400 Header deviceId not found`.

## Умный дом (zigbee) и хосты

- Умный дом станция получает НЕ отдельным JSON-http, а по каналу Алисы
  (alicekit protobuf `alice/protos/api/alicekit/iot/iot_user_info`), а состояние
  своих zigbee-детей пушит на `POST /set_device_capability` (protobuf
  `NAlice.TIotZigbeeNodeCapability`, заголовок `x-yaquasardeviceid`).
- `api.iot.yandex.net/v1.0/user/info` → `403 Forbidden` и с OAuth, и с Bearer —
  у токена станции нет scope `iot:view`/`iot:control`.
- `iot.quasar.yandex.net` — **v6-only** (AAAA `2a02:6b8:0:3400:0:71d:0:80`, A нет).
- `iot.quasar.yandex.ru` — **IPv4 `213.180.193.30`** + AAAA. Станция без
  глобального IPv6 (только link-local wlan0), поэтому ходит на `.ru`.
  По хосту отдаётся SPA «Умный дом» (`X-Application: smarthome`), JSON-API UI
  (`/ui/v1.0/...`, host `iot`=`iot.quasar.yandex.ru` из конфига бандла) с мака
  пока 404 при прямом вызове.
- Локально zigbee-девайс читается из lmdb на станции:
  `/data/quasar/data/zigbee/device.lmdb` (`iot_zigbee_47906071A538C1A4`,
  `_TZ3000_ji4araar`/`TS0011`, OnOff) и
  `/data/quasar/data/capability_states.lmdb`.

## Вывод

- Read Яндекс-устройств и мятные токены/под-устройство JWT — воспроизводимо с
  мака штатно: `GET https://quasar.yandex.net/glagol/device_list`,
  `Authorization: OAuth <authToken из /data/quasar/account_storage.dat>`.
- Умный дом через облако упирается в scope у токена станции. Либо iot-scope
  токен (публичный путь `api.iot.yandex.net`), либо proto/подпись
  `/set_device_capability`, либо чтение lmdb на станции.
