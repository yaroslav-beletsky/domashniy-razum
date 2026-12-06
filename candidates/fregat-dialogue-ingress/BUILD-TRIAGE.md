# Диалог 0.6.0: диагностика local build на «Фрегате»

**Причина сбоя на «Фрегате» пока не подтверждена.** Проверен исходный ZIP с SHA-256 `6077b2a20c25378563d2e296aa3641c321028f3ff44224ca6610345ab5f567ba`, включая внутренний манифест. Сборка ARM64 локально прошла. Релиз и архив не изменены.

## Что делает Supervisor 2026.11.0

- [`AppBuild`](https://github.com/home-assistant/supervisor/blob/2026.11.0/supervisor/apps/build.py) берёт контекст из **каталога самого App**, монтирует его read-only как `/addon` и запускает `docker buildx build . --tag … --file Dockerfile --platform linux/arm64 --pull`, добавляя HA labels и аргументы `BUILD_VERSION=0.6.0`, `BUILD_ARCH=aarch64`. Если рядом есть `Dockerfile.aarch64`, он имеет приоритет. `build.yaml` не требуется и помечен deprecated; без него `BUILD_FROM` не передаётся, как и нужно этому Dockerfile. Отсутствие Dockerfile или неподдерживаемая архитектура имеют собственные ошибки до вызова builder.
- [`DockerApp._build`](https://github.com/home-assistant/supervisor/blob/2026.11.0/supervisor/docker/app.py) запускает `docker:<версия daemon>-cli` через сокет Docker (публичный Docker Hub image, не отдельный daemon). Штатный [Buildroot HA OS 18.5](https://github.com/home-assistant/buildroot/blob/5c344b3789e3f6d620cf11ffab60e522a875cc79/package/docker-engine/docker-engine.mk) задаёт Docker Engine 29.8.2; фактическую версию подтвердит строка `Running command … on docker:…-cli`. [`run_command`](https://github.com/home-assistant/supervisor/blob/2026.11.0/supervisor/docker/manager.py) скачивает CLI-образ, если его нет. `--pull` во время сборки требует доступа к Docker Hub для разрешения pinned Go image; локальный кеш слоёв не исключает обращение за метаданными. Никаких Go-модулей и отдельного Dockerfile frontend эта сборка не скачивает: `GOPROXY=off`, `GOTOOLCHAIN=local`, только stdlib, финальный `scratch`.
- Оба образа доступны в Docker Hub как ARM64/v8: `docker:29.8.2-cli` (платформенный digest `sha256:ee4829f05142f283e277908a1cee1023e88163b596120566eb7c98f28fecb93d`) и закреплённый индекс `golang:1.26-alpine` (`sha256:ecb67f987aa1a57794c91d19ade7ae0209f2f0f5496aaef9e6ae85ddf92d02ab` → ARM64 `sha256:f00ba21309295da612e60611d28ad4c7b9424a74cb42b9fc7ecebaeb83c387a2`, Go 1.26.11). При отсутствии кеша это до ~125 MiB сжатых слоёв двух образов суммарно, не оценка места на диске после распаковки. Доступность из локальной среды не доказывает доступность с «Фрегата».

## Что воспроизведено

На локальном ARM64 Colima с daemon 29.5.2, из **распакованного ZIP**, запущен ARM64 `docker:29.8.2-cli` с рабочим каталогом `/addon`, сокетом локального daemon и теми же платформой, Dockerfile, labels и build args, что у Supervisor. Для диагностики добавлены `--no-cache` и вывод plain. Контекст скопирован внутрь CLI-контейнера (вместо host bind HA OS), содержимое — из проверенного архива. `--pull` успешно разрешил Go-образ, `COPY` нашёл все четыре файла, BuildKit подставил `TARGETARCH=arm64`, компиляция и экспорт прошли, `docker image inspect` подтвердил `linux/arm64`. Бинарник запустился с `--network none`: ожидаемый отказ `--probe-tls` без CA. Это не холодная проверка скачивания всех Go-слоёв и не тест HA OS, его mount, диска или лимитов Pi.

## Что нужно от Девопса — без повторной установки для получения лога

Из уже случившейся попытки взять `ha supervisor logs`: от `Starting build …` до `Could not build image for app local_fregat_dialogue`, включая `Running command … on docker:…`, первый конкретный `ERROR` и весь `Build output` при наличии. [`App.install`](https://github.com/home-assistant/supervisor/blob/2026.11.0/supervisor/apps/app.py) заменяет разные `DockerBuildError` одним `app_build_failed_unknown_error`: сами 31 с не локализуют сбой. Не прикладывать credentials, registry auth или signed URLs из ответа registry.

| Где падает | Что сверять прежде, чем менять релиз |
|---|---|
| `Can't pull image docker:…-cli`, либо не запустился `app_builder_*` | Точный тег, ошибка registry/daemon, mount `/addon`, место на диске; до чтения Dockerfile могло вообще не дойти. |
| `load metadata`, `failed to authorize`, ошибка скачивания слоя | Какой именно образ/слой; DNS, TLS/время или rate limit по тексту конкретной ошибки. Не убирать pin и не отключать TLS. |
| `COPY` / `failed to calculate checksum` | На установленном источнике проверить `Dockerfile`, `config.yaml`, `main.go`, `panel.html`, `panel.js`, `panel.css` по `SHA256SUMS`, убедиться, что нет лишних `Dockerfile.aarch64` или `.dockerignore`, исключающего файлы. Видимость в Store этого не гарантирует. |
| `RUN go build` | Полный stderr Go. При `killed` / exit 137 — подтвердить OOM сообщением ядра/daemon, не делать вывод только из кода выхода. |
| `exporting` / `Can't get image metadata` | Ошибка записи/распаковки или проверки локального тега daemon; это не ошибка исходного Go-кода. |

До подтверждения конкретной ветки ничего не пересобирать для выкладки; нет оснований добавлять `build.yaml`, заменять базу или выпускать 0.6.1.
