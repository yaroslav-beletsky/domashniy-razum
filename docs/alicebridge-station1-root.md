# Root на Станции 2018 (YNDX-0001) через AliceBridge

**Дата:** 2026-12-01
**Метод:** Запись boot-root.img в раздел загрузчика
**Платформа:** Allwinner R18 (sun50iw1p1), Android 6.0.1, плата tulip-d1

## Почему sync-метод не работает

На Станции 2018 (Android) в `quasar.cfg` отсутствует `quasmodromNetworkActivateCmd`.
Sequence-патчи (off→on) не парсятся Android-парсером.
TV-платформа (`com.yandex.tv.services.platform`) не даёт результата.

## Что нужно

1. **Android-телефон** с Android 12L+ (API 32), ARM64
   - Или Android 13+ с Shizuku (без root телефона)
2. **AliceBridge APK** — `tools/alicebridge/AliceBridge.apk`
3. **boot-root.img** — `tools/alicebridge/boot-root.img`
4. **«Дом с Алисой»** — установлено на телефоне

## Процедура

### 1. Подготовка
- Установить AliceBridge.apk на телефон
- Если есть root на телефоне — установить KernelSU менеджер
- Если нет root — установить Shizuku и настроить беспроводную отладку

### 2. Сброс колонки
- Сбросить Станцию 2018 к заводским настройкам
- Это удалит все настройки

### 3. Запуск AliceBridge
- Открыть AliceBridge → «Начать настройку»
- Выбрать KernelSU (или Shizuku)
- Дождаться запуска точки доступа (имя и пароль появятся в приложении)

### 4. Подключение колонки
- В «Доме с Алисой» добавить колонку
- Подключить колонку к точке доступа AliceBridge
- Вернуться в AliceBridge и ждать подключения ADB

### 5. Получение root
- AliceBridge подключится по ADB (uid=0)
- Проверит модель и исходный boot
- Сохранит резервную копию boot на телефон
- Запишет `boot-root.img` в раздел загрузчика
- Сверит SHA-256 записанного раздела

### 6. Завершение
- Указать обычную сеть Wi-Fi на экране домашнего Wi-Fi
- Подключить телефон к той же сети
- Дождаться повторного подключения колонки
- Перезагрузить телефон (если использовался DFRoot)

## После root

- **SSH:** root / пароль `1`, порт 22
- **Сменить пароль:** `passwd`
- **ADB:** постоянный, порт 5555
- **OTA:** отключены автоматически

## Источники

- boot-root.img: `http://78.24.223.83/station1/boot-root.img`
- APK: https://github.com/Yandex-Station-Universal-Repo/AliceBridge_APP/releases
- Инструкция: https://hackalice.me/start/root-android/
- YAM tool: https://github.com/nyakokitsu/yam
