# Навыки OpenClaw у агента `brain`

Срез только для чтения, 5 декабря 2026. Gateway OpenClaw **2026.11.8** в контейнере `openclaw-station` (Debian ARM64) на Mac mini. Конфиг не менялся, Gateway не перезапускался, в контейнер ничего не ставилось.

## Сводка

**50 bundled-навыков**, все в `/app/skills/<name>/SKILL.md`. Workspace-навыков нет: ни в `/home/node/.openclaw/workspace`, ни в `workspace-brain`, ни в `workspace-main`/`workspace-general`. Папки `skills/` там нет, `SKILL.md` вне `/app/skills` не найден. В `/app/skills` ещё лежит `pyproject.toml` — это не навык.

| Группа | Сколько | Смысл |
| --- | ---: | --- |
| Голос | 5 | Короткий устный ответ или действие, которое агент делает сам, без длинной цепочки и без картинки |
| Работа | 14 | Полезно в чате с MacBook или телефона; голосом неудобно или не уложится в потолок |
| Не нужно | 31 | Картинка/файл, дубль, нет бинарника или ключа, узкий чужой сервис, только macOS |

Голосовой потолок — около 9,2 с на ход модели (`HARD_VOICE_DEADLINE_MS = 12_000`, `FINAL_RESERVE_MS = 2800`). Ответ озвучивается текстом. Модель `brain` — Kimi K2.6, текстовая, без зрения.

Сразу после включения заработают только навыки без обязательного бинарника и ключа: **weather**, **healthcheck**, **skill-creator**, **node-connect**, **control-ui**, **clawhub** (поиск), **spike**, **coding-agent** как инструкция. Остальные ждут установки CLI или ключей — список внизу.

## Статус у `brain` и как включить

Сейчас **все 50 заблокированы фильтром агента**. В конфиге Mac mini `~/Documents/docker/openclaw-station/config/openclaw.json`:

- `agents.entries.brain.skills = []` — ключ есть, массив пустой;
- `agents.defaults.skills = []` — то же умолчание.

Пустой массив — это явный allowlist «ничего», а не «не настроено». Код фильтра (`agent-filter`, `isSessionSkillEnabled`): навык проходит, только если его имя есть в списке. Поэтому Control UI на `/settings/agents/brain/skills` показывает каждый навык как `blocked by agent filter`. Отдельного read-only RPC в этом срезе не вызывал: конфиг и код условия совпадают, а `skills.status` через Gateway здесь не поднимался.

Переключатель на этой странице дописывает имя навыка в **`agents.entries.brain.skills`** (не в `defaults` и не в `skills.entries.<name>.enabled`). Префикс `agents` в каталоге reload Gateway помечен `kind: "none"`: **рестарт Gateway не нужен**. Список навыков собирается заново при сборке промпта, так что хватает **нового хода**. Уже идущий ход колонки новый навык не подхватит.

Включение само по себе навык не чинит. Поверх фильтра Gateway ещё проверяет бинарники, env и `os`. Бинарника нет — навык останется недоступным модели, даже если имя уже в списке.

Важно для голоса: у `brain` сейчас `tools.deny` режет shell и файлы. Навык, которому нужен `exec`, после включения всё равно не выполнит команду, пока этот запрет не снят отдельно. Навыки «только инструкция» (погода, healthcheck как чеклист, skill-creator) от shell не зависят.

## Голос

По полезности. «Сразу» значит: бинарник и ключ не нужны, после добавления имени в allowlist модель уже может следовать инструкции.

| Навык | Что делает | Что нужно | Статус | Комментарий |
| --- | --- | --- | --- | --- |
| weather | Погода и короткий прогноз по городу | Сеть, `web_fetch` или `curl` к wttr.in. `curl` в контейнере есть. Ключ не нужен | blocked | Сразу. «Какая погода» → «в Москве 2 градуса, пасмурно, вечером дождь». Один запрос, укладывается в потолок |
| blogwatcher | Что нового в уже добавленных RSS/блогах | Бинарник `blogwatcher` — **нет**. Плюс `exec` | blocked | Голос и чат. «Что нового» → два-три заголовка. Сначала установка и один раз добавить ленты |
| summarize | Краткий пересказ ссылки, статьи, ролика | Бинарник `summarize` — **нет**. Ключ модели (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY` или `XAI_API_KEY`) и сеть | blocked | Голос и чат. «О чём эта ссылка» → 3–4 фразы. Чужой сервис часто не успеет за 9 с; в чате нормально. YouTube/PDF — только чат |
| notion | Найти или зачитать страницу Notion | `curl` есть, CLI `ntn` нет. Токен `NOTION_API_TOKEN` | blocked | Голос и чат. «Что в заметке про отпуск» → короткий абзац. Правки и файлы — в чат. Нужны токен и `exec` |
| trello | Карточки и списки на доске | `curl` есть, `jq` **нет**. `TRELLO_API_KEY` и `TRELLO_TOKEN` | blocked | Голос и чат. «Что на сегодня в Trello» → названия карточек. Нужны ключи, `jq` и `exec` |

Свет и музыка в этот список не попали: домашний Hue/Sonos/Spotify этими навыками не подтверждены, а свои колонки уже ходят другим маршрутом (agent-service → HA). Включать `openhue` / `sonoscli` / `spotify-player` ради голоса не стоит, пока нет самого устройства и CLI.

## Работа

Имеет смысл в веб-чате с MacBook или телефона. Голосом либо длинная цепочка `exec`, либо результат нечего произносить.

| Навык | Что делает | Что нужно | Статус | Комментарий |
| --- | --- | --- | --- | --- |
| healthcheck | Чеклист аудита хоста OpenClaw: SSH, сеть, бэкапы, Gateway | Только инструкция. Команды — если разрешат `exec` | blocked | Сразу как памятка. Правки по нему не автоматические: навык требует спросить перед изменением |
| skill-creator | Пишет и проверяет свои SKILL.md | Только инструкция, файлы пишет агент | blocked | Сразу в чате. Голосом бессмысленно |
| clawhub | Ищет плагины и навыки в ClawHub, ставит по просьбе | `openclaw` в контейнере есть. Сеть. Установка — отдельное согласие | blocked | Сразу для поиска. Ставить пакеты из колонки не надо |
| github | Issues, PR, CI, релизы через `gh` | `gh` **нет** (в контейнере есть только `git`). Вход `gh auth` | blocked | Основной рабочий навык для репозиториев, но только чат |
| gh-issues | Берёт issues, поднимает фоновых агентов, открывает PR | `git` есть, `gh` нет. `GH_TOKEN` | blocked | Тяжёлый чатовый сценарий, не голос |
| coding-agent | Отдаёт задачу Codex, Claude Code или OpenCode | Любой из `claude` / `codex` / `opencode` — **ни одного**. Плюс `skills.entries.coding-agent.enabled` | blocked | Инструкция видна сразу, работать нечему. Дублирует OpenCode на MacBook |
| summarize | Пересказ URL, PDF, локального файла, YouTube | см. голос | blocked | В чате полезнее, чем в колонке: можно длиннее и с файлом |
| notion | Страницы, поиск, комментарии Notion | см. голос | blocked | Создание и правка — чат |
| trello | Доски, списки, карточки | см. голос | blocked | Разбор доски — чат |
| blogwatcher | Ленты RSS, список обновлений | см. голос | blocked | Длинный дайджест — чат |
| obsidian | Заметки vault через официальный CLI | `obsidian` **нет**. Приложение должно быть запущено, CLI включён в нём | blocked | Имеет смысл только на Mac, где открыт Obsidian, не из контейнера ARM |
| himalaya | Почта IMAP/SMTP: список, чтение, ответ | `himalaya` **нет**, конфиг аккаунта | blocked | Чат. Секреты ящика в чат не класть |
| gog | Gmail, Calendar, Drive, Contacts, Docs, Sheets | `gog` **нет**, OAuth Google | blocked | Самый полезный «офисный» навык, если появится аккаунт и CLI |
| mcporter | Вызов MCP-серверов из CLI | `mcporter` **нет** | blocked | У Gateway MCP уже свой. Навык нужен только для ручной отладки в чате |
| spike | Короткий прототип «это вообще возможно?» и вердикт | Инструкция, пишет файлы во временный каталог | blocked | Сразу как метод. Голосом прототип некуда деть |
| node-connect | Разбор, почему клиент Control UI не коннектится к Gateway | Инструкция, команды `openclaw` (`openclaw` есть) | blocked | Сразу для диагностики в чате. С колонки не спросить |
| control-ui | Сессии, доски и виджеты Control UI | Инструменты UI Gateway, не shell | blocked | Сразу, но только сидя в веб-UI. Голос этого не видит |
| node-inspect-debugger | Отладка Node: breakpoints, heap, CPU | `node` есть | blocked | Чат, долгая интерактивная сессия |
| python-debugpy | pdb и debugpy | `python3` есть, пакет `debugpy` не проверялся | blocked | Чат. Голосом отладчик бесполезен |

`tmux` сюда не кладу: бинарника нет, а интерактивные сессии в этом контейнере не заведены.

## Не нужно

| Навык | Что делает | Что нужно | Статус | Комментарий |
| --- | --- | --- | --- | --- |
| diagram-maker | SVG/HTML и Excalidraw-схемы | Ничего, пишет файл | blocked | Картинка. Модель без зрения, колонка файл не покажет |
| visualize | Виджеты и дашборды через `show_widget` | Инструмент UI | blocked | Только экран Control UI |
| meme-maker | Картинки мемов | `node` есть, качает шаблоны, нужен браузерный рендер | blocked | Файл-картинка |
| gifgrep | Поиск и скачивание GIF, нарезка кадров | `gifgrep` нет | blocked | Картинки |
| songsee | Спектрограммы аудио | `songsee` нет | blocked | Картинка |
| nano-pdf | Правка PDF фразой | `nano-pdf` нет, нужен `uv` | blocked | Файл. `uv` в контейнере нет |
| camsnap | Кадр или клип с RTSP/вебкамеры | `camsnap` нет | blocked | Картинка. Свои камеры уже через другой MCP, его не трогал |
| peekaboo | Скриншот и клики по UI macOS | только macOS, `peekaboo` нет | blocked | Контейнер Linux. Плюс захват экрана |
| model-usage | Сводка трат CodexBar по моделям | `codexbar` нет, только macOS/Linux-логи | blocked | Нет бинарника и логов Codex/Claude в контейнере |
| openai-whisper | Локальная расшифровка аудио | `whisper` нет | blocked | Колонка уже приносит текст. Модель качается в кэш, это минуты |
| openai-whisper-api | Расшифровка через OpenAI Audio | `curl` и `node` есть, нужен `OPENAI_API_KEY` | blocked | Платный внешний API. Голос и так текст |
| sag | Озвучка ElevenLabs | `sag` нет, `ELEVENLABS_API_KEY` | blocked | Колонка озвучивает сама. Платный дубль |
| sherpa-onnx-tts | Локальный TTS | env `SHERPA_ONNX_RUNTIME_DIR` и `SHERPA_ONNX_MODEL_DIR`, скачивание runtime | blocked | Дубль озвучки колонки. В манифесте нет сборки под linux-arm64 |
| apple-notes | Заметки Apple Notes | только macOS, `memo` нет | blocked | Из Debian-контейнера не достать |
| apple-reminders | Напоминания Apple | только macOS, `remindctl` нет | blocked | То же |
| bear-notes | Заметки Bear | только macOS, `grizzly` нет | blocked | То же |
| things-mac | Задачи Things 3 | только macOS, `things` нет | blocked | То же |
| 1password | Секреты через CLI `op` | `op` нет, десктопное приложение 1Password | blocked | Секреты в голосовой чат не нужны |
| blucli | Колонки BluOS | `blu` нет, сами колонки в LAN | blocked | Дома не подтверждены |
| eightctl | Кровать Eight Sleep | `eightctl` нет, аккаунт | blocked | Устройства нет |
| openhue | Лампы Philips Hue | `openhue` нет, мост Hue | blocked | Свет уже умеет HA-маршрут колонок |
| sonoscli | Колонки Sonos | `sonos` нет | blocked | Свои колонки — Яндекс Станции, не Sonos |
| spotify-player | Плеер Spotify | `spogo` или `spotify_player` нет, Premium | blocked | Музыка колонки идёт через Алису, не через этот CLI |
| ordercli | Заказы Foodora | `ordercli` нет, логин | blocked | Сервиса в этом доме нет |
| goplaces | Поиск мест Google Places | `goplaces` нет, `GOOGLE_PLACES_API_KEY` | blocked | Платный API. «Где рядом кафе» модель может сказать и без навыка, хуже, но без счёта |
| oracle | Второе мнение другой модели по файлам | `oracle` нет, API-ключ или браузерный ChatGPT | blocked | Долго, платно, мимо голосового потолка |
| gemini | Разовый вызов Gemini CLI | `gemini` нет, ключ Google | blocked | Вторая модель рядом с Kimi не нужна |
| xurl | Посты, поиск, ЛС в X | `xurl` нет, токены в `~/.xurl` | blocked | Соцсеть, не домашний ассистент |
| create-template | Черновик шаблона агента для публикации | Ручной вызов из Control UI, `disable-model-invocation` | blocked | Только кнопка в UI, не разговор |
| tmux | Чужие tmux-панели: смотреть и слать клавиши | `tmux` нет | blocked | В контейнере сессий нет |

## Что требует установки или ключей

Бинарники сверены одним `command -v` внутри `openclaw-station`, сами утилиты не запускались. **Есть:** `git`, `node`, `python3`, `curl`, `openclaw`. **Нет:** всё остальное из таблицы.

| Навык | Нет в контейнере | Ещё нужно |
| --- | --- | --- |
| 1password | `op` | приложение 1Password, вход |
| apple-notes | `memo` | macOS |
| apple-reminders | `remindctl` | macOS |
| bear-notes | `grizzly` | macOS |
| blogwatcher | `blogwatcher` | один раз добавить ленты |
| blucli | `blu` | колонки BluOS в сети |
| camsnap | `camsnap` | URL камеры |
| coding-agent | `claude`, `codex`, `opencode` | флаг `skills.entries.coding-agent.enabled` |
| eightctl | `eightctl` | аккаунт Eight Sleep |
| gemini | `gemini` | ключ Google |
| gh-issues | `gh` | `GH_TOKEN` |
| gifgrep | `gifgrep` | сеть |
| github | `gh` | `gh auth` или `GH_TOKEN` |
| gog | `gog` | OAuth Google |
| goplaces | `goplaces` | `GOOGLE_PLACES_API_KEY` |
| himalaya | `himalaya` | IMAP/SMTP аккаунт |
| mcporter | `mcporter` | доступный MCP |
| model-usage | `codexbar` | локальные логи CodexBar |
| nano-pdf | `nano-pdf` | `uv` |
| notion | `ntn` (есть запасной `curl`) | `NOTION_API_TOKEN` |
| obsidian | `obsidian` | запущенный Obsidian с CLI |
| openai-whisper | `whisper` | место под модели |
| openai-whisper-api | бинарники есть | `OPENAI_API_KEY` |
| openhue | `openhue` | Hue Bridge |
| oracle | `oracle` | API-ключ или браузер |
| ordercli | `ordercli` | логин Foodora |
| peekaboo | `peekaboo` | macOS и разрешение захвата экрана |
| sag | `sag` | `ELEVENLABS_API_KEY` |
| sherpa-onnx-tts | runtime не распакован | два env-пути и модель; linux-arm64 в манифесте нет |
| songsee | `songsee` | аудиофайл, для части форматов `ffmpeg` (его тоже нет) |
| sonoscli | `sonos` | колонки Sonos |
| spotify-player | `spogo`, `spotify_player` | Spotify Premium |
| summarize | `summarize` | ключ OpenAI, Anthropic или xAI |
| things-mac | `things` | macOS и Things 3 |
| tmux | `tmux` | живые сессии |
| trello | `jq` (`curl` есть) | `TRELLO_API_KEY`, `TRELLO_TOKEN` |
| xurl | `xurl` | токены X |

Без установки и без ключа, только allowlist: **weather**, **healthcheck**, **skill-creator**, **node-connect**, **control-ui**, **clawhub**, **spike**, **diagram-maker**, **visualize**, **create-template**, **meme-maker** (формально `node` уже есть).

## Как включал бы один навык

1. Открыть `https://openclaw.home.ru/settings/agents/brain/skills`.
2. Снять блок с одного навыка. UI добавит его имя в `agents.entries.brain.skills`.
3. Рестарт Gateway не нужен. Проверять следующим новым ходом, не текущим.
4. Если навык из списка «требует установки», одного переключателя мало: CLI или ключ должны появиться в контейнере, и для CLI ещё нужен разрешённый `exec`. Пока `tools.deny` режет shell, такой навык останется инструкцией без действия.
