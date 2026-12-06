import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
const SECRETS_DIR = process.env.AGENT_SECRETS_DIR ?? "secrets/agent";
function ensureDir(p) {
    fs.mkdirSync(path.dirname(p), { recursive: true });
}
/** Раскрытие ведущей `~` в путях из env (например HOME_OPS_DIR). */
function expandHome(p) {
    if (p === '~')
        return os.homedir();
    if (p.startsWith('~/'))
        return path.join(os.homedir(), p.slice(2));
    return p;
}
function loadPepper() {
    if (process.env.KEY_PEPPER)
        return process.env.KEY_PEPPER;
    const pepperFile = process.env.KEY_PEPPER_FILE ?? path.join(SECRETS_DIR, ".pepper");
    try {
        const v = fs.readFileSync(pepperFile, "utf8").trim();
        if (v)
            return v;
    }
    catch {
        /* first boot */
    }
    const pepper = crypto.randomBytes(32).toString("hex");
    ensureDir(pepperFile);
    fs.writeFileSync(pepperFile, pepper, { mode: 0o600 });
    return pepper;
}
/** Парсинг ALFRED_LIVE_LOCAL_MAP: "cloudId=iot_zigbee_hex,…" → Record<cloudId, zigbeeId>. */
function parseLiveLocalMap(raw) {
    const out = {};
    for (const entry of raw.split(",")) {
        const eq = entry.indexOf("=");
        if (eq <= 0)
            continue;
        const k = entry.slice(0, eq).trim();
        const v = entry.slice(eq + 1).trim();
        if (k && v)
            out[k] = v;
    }
    return out;
}
/** Парсинг GLAGOL_ENDPOINTS: "192.168.88.48=host.docker.internal:19648,…"
 *  → { ip → { host, port } }. Экспортировано для тестов. */
export function parseGlagolEndpoints(raw) {
    const out = {};
    for (const entry of String(raw ?? "").split(",")) {
        const eq = entry.indexOf("=");
        if (eq <= 0)
            continue;
        const ip = entry.slice(0, eq).trim();
        const hostPort = entry.slice(eq + 1).trim();
        const colon = hostPort.lastIndexOf(":");
        if (!ip || colon <= 0)
            continue;
        const host = hostPort.slice(0, colon).trim();
        const port = Number(hostPort.slice(colon + 1).trim());
        if (!host || !Number.isInteger(port) || port <= 0 || port > 65535)
            continue;
        out[ip] = { host, port };
    }
    return out;
}
export const config = {
    homeProvider: process.env.HOME_PROVIDER === 'ha' ? 'ha' : 'off',
    homeHaUrl: process.env.HOME_HA_URL ?? '',
    homeHaTokenFile: process.env.HOME_HA_TOKEN_FILE ?? '',
    homeHaBudgetMs: Math.max(1, Math.min(10000, Number(process.env.HOME_HA_BUDGET_MS ?? 4000) || 4000)),
    homeHaAllow: process.env.HOME_HA_ALLOW ?? '',
    homeHaCatalogLights: process.env.HOME_DISPATCH === '1' && process.env.HOME_HA_CATALOG_LIGHTS === '1',
    homeOpsDir: expandHome(process.env.HOME_OPS_DIR ?? '~/.local/state/station-llm/home-ops'),
    maxBotToken: process.env.MAX_BOT_TOKEN ?? "",
    maxChatId: process.env.MAX_CHAT_ID ?? "",
    maxUserId: process.env.MAX_USER_ID ?? "",
    maxApiBase: (process.env.MAX_API_BASE ?? "https://platform-api.max.ru").replace(/\/+$/, ""),
    alertsEnabled: process.env.ALERTS_ENABLED === "0" ? false : !!(process.env.MAX_BOT_TOKEN && (process.env.MAX_CHAT_ID || process.env.MAX_USER_ID)),
    stationMonitor: process.env.STATION_MONITOR === "1",
    port: Number(process.env.PORT ?? 4100),
    host: process.env.HOST ?? "0.0.0.0",
    litellmBaseUrl: (process.env.LITELLM_BASE_URL ?? "http://litellm:4000/v1").replace(/\/+$/, ""),
    litellmApiKey: process.env.LITELLM_API_KEY ?? "",
    adminToken: process.env.AGENT_ADMIN_TOKEN ?? "",
    dbPath: process.env.AGENT_DB_PATH ?? path.join(SECRETS_DIR, "agent.db"),
    secretsFile: process.env.AGENT_SECRETS_FILE ?? path.join(SECRETS_DIR, "mcp.env"),
    stdioAllow: (process.env.MCP_STDIO_ALLOW ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    pepper: loadPepper(),
    healthIntervalMs: Number(process.env.MCP_HEALTH_INTERVAL_MS ?? 30_000),
    // Панель station-llm: управление колонками (control API) и список станций (announce).
    // Локально — http://127.0.0.1:3000, в docker-сети home — http://station-llm-panel:3000.
    panelUrl: (process.env.PANEL_URL ?? "http://127.0.0.1:3000").replace(/\/+$/, ""),
    // Home Assistant: REST API для builtin__home. Не заданы — инструмент честно отвечает
    // «умный дом не подключён», не падая.
    haUrl: (process.env.HA_URL ?? "").replace(/\/+$/, ""),
    haToken: process.env.HA_TOKEN ?? "",
    // Локальный glagold (порт 1961 станций): adb-подключение к колонке-донору, с которой
    // читаются кэш станций (/data/quasar/devices.json) и GSDK-токены (/data/quasar/gsdkTokens.json).
    // Пусто — builtin__announce честно отвечает, что механизм не настроен.
    adbPath: process.env.ADB_PATH ?? "adb",
    glagolProbe: process.env.GLAGOL_PROBE ?? "",
    // Умный дом Яндекса: OAuth Bearer (scope iot:view+iot:control) для
    // https://api.iot.yandex.net. Пусто — builtin__smart_home честно отказывает.
    quasarIotToken: process.env.QUASAR_IOT_TOKEN ?? "",
    // Alfred — офлайн NLU быстрого пути (модель alfred-1 из home-nlu-spec,
    // read-only). Каталог модели задаётся ALFRED_MODEL_DIR; режим на станцию
    // (stations.alfred_mode): off | shadow | dry_run | live (live — см. ниже).
    alfredMinConfidence: Number(process.env.ALFRED_MIN_CONFIDENCE ?? 0.85),
    alfredStateTtlMs: Number(process.env.ALFRED_STATE_TTL_MS ?? 5 * 60_000),
    alfredClarifyTtlMs: Number(process.env.ALFRED_CLARIFY_TTL_MS ?? 90_000),
    // Подтверждённые владельцем привязки (alfred/policy.ts): путь к JSON-файлу
    // вне git. Пусто — выключено, resolver работает без правил.
    alfredConfirmedBindingsFile: process.env.ALFRED_CONFIRMED_BINDINGS_FILE ?? "",
    // Alfred live — ограниченное реальное выполнение fast path (alfred/live.ts).
    // Действует только при stations.alfred_mode='live' И станции в allowlist;
    // устройства — только из allowlist (одна лампа «Кухня»). Оба списка пусты по
    // умолчанию → live ни для кого не активен (поведение = dry_run, fail-closed).
    alfredLiveStations: (process.env.ALFRED_LIVE_STATIONS ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    alfredLiveDevices: (process.env.ALFRED_LIVE_DEVICES ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    // Таймауты POST действия и readback после него. Общий голосовой бюджет
    // 12 с (HARD_VOICE_DEADLINE_MS, не меняется): POST до 6.5 с (замер на живой
    // лампе ~5.2 с) + readback до 2.5 с + запас на синтез/сеть. Лимиты
    // раннера и readback-бюджет не меняются.
    alfredLiveActionTimeoutMs: Number(process.env.ALFRED_LIVE_ACTION_TIMEOUT_MS ?? 6500),
    alfredLiveReadbackTimeoutMs: Number(process.env.ALFRED_LIVE_READBACK_TIMEOUT_MS ?? 1800),
    // Readback после POST: хаб Яндекса часто опаздывает (POST 200 +
    // DEVICE_UNREACHABLE, а GET ещё 2–10 с показывает старое состояние), поэтому
    // читаем серией коротких попыток с backoff в общем потолке ~2.5 с. POST при
    // этом НЕ повторяется никогда — перечитывается только состояние; действующий
    // режим станции и лимиты голосового дедлайна не меняются.
    alfredLiveReadbackBudgetMs: Number(process.env.ALFRED_LIVE_READBACK_BUDGET_MS ?? 2500),
    alfredLiveReadbackAttempts: Number(process.env.ALFRED_LIVE_READBACK_ATTEMPTS ?? 3),
    alfredLiveReadbackBackoffMs: Number(process.env.ALFRED_LIVE_READBACK_BACKOFF_MS ?? 350),
    // Сколько неподтверждённая мутация блокирует повторный POST (даблклик/повтор).
    alfredLivePendingTtlMs: Number(process.env.ALFRED_LIVE_PENDING_TTL_MS ?? 10_000),
    // TTL последней цели станции (live): «выключи»/«включи» без объекта
    // (плюс «погаси»/«сделай светлее») применяются к ней в пределах окна
    // владельца 5–10 минут (8 минут — середина). Окно длиннее 10 минут
    // рискует «включить» цель, о которой владелец уже забыл; короче 5 —
    // теряется смысл «сейчас скажу ещё» после паузы.
    alfredLiveLastTargetTtlMs: Number(process.env.ALFRED_LIVE_LAST_TARGET_TTL_MS ?? 480_000),
    // Alfred live — ЛОКАЛЬНЫЙ провайдер исполнения (alfred/live-local.ts) через
    // форк quasar-bridge на колонке-хабе: кейс в iot.cases → Push-директива →
    // maind (completed=SUCCESS). Пустой serial (дефолт) — провайдер ВЫКЛЮЧЕН и
    // все устройства идут прежним облачным путём без изменений. Включается
    // только для устройств из ALFRED_LIVE_DEVICES, у которых в
    // ALFRED_LIVE_LOCAL_MAP есть zigbee id (iot_zigbee_<16 hex>).
    alfredLiveLocalSerial: process.env.ALFRED_LIVE_LOCAL_SERIAL ?? "",
    // Общий бюджет локальной попытки (push кейса + ожидание iot_case_result и
    // completed=SUCCESS). Замер на живом хабе: on 1.3 с, off 1.9 с.
    alfredLiveLocalBudgetMs: Number(process.env.ALFRED_LIVE_LOCAL_BUDGET_MS ?? 2500),
    // Карта cloud deviceId → zigbee endpoint id: "uuid1=iot_zigbee_AAAA…,uuid2=…".
    // Без записи устройство остаётся на облачном пути (дефолт не меняется).
    alfredLiveLocalMap: parseLiveLocalMap(process.env.ALFRED_LIVE_LOCAL_MAP ?? ""),
    // Alfred state probe — read-only наблюдение за состоянием одного resolved
    // устройства (alfred/observe.ts). Opt-in: ALFRED_STATE_PROBE=1 и ровно один
    // ALFRED_STATE_PROBE_DEVICE; без них — ни одного сетевого вызова.
    alfredStateProbe: process.env.ALFRED_STATE_PROBE === "1",
    alfredStateProbeDevice: process.env.ALFRED_STATE_PROBE_DEVICE ?? "",
    alfredStateProbeTimeoutMs: Number(process.env.ALFRED_STATE_PROBE_TIMEOUT_MS ?? 1000),
    alfredStateProbeTtlMs: Number(process.env.ALFRED_STATE_PROBE_TTL_MS ?? 45_000),
    alfredStateProbeNegTtlMs: Number(process.env.ALFRED_STATE_PROBE_NEG_TTL_MS ?? 8_000),
    alfredStateProbeMinIntervalMs: Number(process.env.ALFRED_STATE_PROBE_MIN_INTERVAL_MS ?? 1500),
    // Адресный тестовый dry_run маршрут (одна привязка станция+агент → изолированный
    // HTTP dry_run обработчик на этом же хосте, напр. alfred-local-test на 127.0.0.1:4191).
    // Off по умолчанию; включение — только явным DRYRUN_ROUTE_ENABLED=1. Upstream
    // фиксирован конфигом (https или loopback http — «TLS/защищённый туннель»),
    // ключ — из env или файла секретов (DRYRUN_ROUTE_KEY), ошибки upstream НЕ
    // фолбэкаются в раннер: клиент получает фиксированную нейтральную фразу.
    dryRunRoute: process.env.DRYRUN_ROUTE_ENABLED === "1",
    dryRunRouteStation: process.env.DRYRUN_ROUTE_STATION ?? "",
    dryRunRouteAgent: process.env.DRYRUN_ROUTE_AGENT ?? "home",
    dryRunRouteUpstream: (process.env.DRYRUN_ROUTE_UPSTREAM ?? "").replace(/\/+$/, ""),
    dryRunRouteKey: process.env.DRYRUN_ROUTE_KEY ?? "",
    dryRunRouteTimeoutMs: Number(process.env.DRYRUN_ROUTE_TIMEOUT_MS ?? 2500),
    // Marker-only режим (отдельный от dry_run маршрута, off по умолчанию):
    // перехватывает РОВНО одну точную нормализованную фразу для одной привязки
    // станция+агент после штатной auth и реально передаёт запрос на фиксированный
    // защищённый/loopback upstream .207 (он пишет trace и возвращает ответ).
    // ВСЕ несовпадения (включая обычный текст той же станции) остаются на прежнем
    // пути без изменений. При сбое upstream только маркер получает нейтральную
    // ошибку; мутаций нет. Доказывает доставку фразы до .207, не распознавание.
    markerEnabled: process.env.MARKER_ENABLED === "1",
    markerStation: process.env.MARKER_STATION ?? "",
    markerAgent: process.env.MARKER_AGENT ?? "home",
    markerPhrase: process.env.MARKER_PHRASE ?? "",
    markerUpstream: (process.env.MARKER_UPSTREAM ?? "").replace(/\/+$/, ""),
    markerKey: process.env.MARKER_KEY ?? "",
    markerTimeoutMs: Number(process.env.MARKER_TIMEOUT_MS ?? 2500),
    // OpenClaw — разговорный мозг (opt-in, Половина 1: только разговор без
    // инструментов). Глобальный выключатель: без OPENCLAW_ENABLED=1 ВСЕ
    // станции идут прежним legacy-путём (loop/runner.ts) независимо от
    // stations.brain — это и есть строка отката. Селекция станций — поле
    // stations.brain ('legacy' по умолчанию, 'openclaw' для пилота «Детская»).
    openClawEnabled: process.env.OPENCLAW_ENABLED === "1",
    // Gateway OpenClaw в приватной docker-сети openclaw-brain (контейнер↔контейнер,
    // без published port). Публичного входа в OpenClaw нет.
    openClawBaseUrl: (process.env.OPENCLAW_BASE_URL ?? "http://openclaw-station-test:18789").replace(/\/+$/, ""),
    // Bearer Gateway-токен (тот же секрет лежит в runtime.env OpenClaw).
    openClawToken: process.env.OPENCLAW_GATEWAY_TOKEN ?? "",
    // Agent-target в запросе к Gateway (поле model; НЕ модель провайдера).
    openClawAgentTarget: process.env.OPENCLAW_AGENT_TARGET ?? "openclaw/default",
    // Agent-target для lane general (родной MCP OpenClaw): агент general в
    // конфиге гейтвея не запрещает bundle-mcp, main — запрещает. Пусто —
    // general-ходы идут на openClawAgentTarget (MCP недоступен, fail-closed).
    openClawAgentTargetGeneral: process.env.OPENCLAW_AGENT_TARGET_GENERAL ?? "",
    // MCP-серверы гейтвея (mcp.servers, через запятую) для fail-closed фильтра
    // facade: родные MCP-тулзы OpenClaw зовутся <server>__<tool>.
    openClawMcpServers: (process.env.OPENCLAW_MCP_SERVERS ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    // Токен model-facade: им OpenClaw авторизуется на /internal/openclaw/v1.
    // Пусто — facade выключен (fail-closed), инференс OpenClaw невозможен.
    openClawFacadeToken: process.env.OPENCLAW_FACADE_TOKEN ?? "",
    // Потолок ОДНОГО model-вызова в facade; абсолютный дедлайн turn
    // (12 с с резервом) держит brain router, отменяя весь agent run.
    openClawFacadeCallMs: Math.max(1, Number(process.env.OPENCLAW_FACADE_CALL_MS ?? 10_000) || 10_000),
    // Диагностический дамп запросов facade (полные messages/tools, без ключей)
    // в jsonl-файл. Пусто = выключено. Только для отладки промптов OpenClaw.
    openClawFacadeDump: process.env.OPENCLAW_FACADE_DUMP ?? "",
    // Усилие размышлений thinking-моделей в model-вызовах facade. GLM-5.3-Flash
    // — принудительное мышление (docs.z.ai: отключить нельзя), на agent-loop
    // промпте OpenClaw (~28k символов) оно выжигает весь max_tokens и отдаёт
    // пустой content за 5–13 с. effort=low: те же ответы за ~2 с. Пусто = не
    // отправлять параметр (модель сама решает, как думать).
    openClawFacadeReasoningEffort: process.env.OPENCLAW_FACADE_REASONING_EFFORT ?? "low",
    // Половина 2: проекция реестра инструментов в OpenClaw-ходы. "0" —
    // отключить (разговорный режим Половины 1), по умолчанию включено.
    openClawTools: process.env.OPENCLAW_TOOLS !== "0",
    // Файл персоны (слои, persona-station.md §8). Отсутствует/битый → станции
    // с brain='openclaw' честно уходят в legacy fallback (audit пишет причину).
    personaFile: process.env.PERSONA_FILE ?? "config/persona.home.yaml",
    // --- ЭТАП 1 lanes-mcp: классификатор классов задач + канал yandex_service ---
    // Классификатор (det. словари, до Альфреда и мозга): off по умолчанию;
    // активен только для станций из LANES_CLASSIFIER_STATIONS (fail-closed).
    lanesClassifierStations: (process.env.LANES_CLASSIFIER_STATIONS ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    lanesMinConfidence: Number(process.env.LANES_MIN_CONFIDENCE ?? 0.85),
    lanesMinMargin: Number(process.env.LANES_MIN_MARGIN ?? 0.15),
    lanesClarifyTtlMs: Number(process.env.LANES_CLARIFY_TTL_MS ?? 90_000),
    // Мапа «ip станции → host:port» для glagol-TLS (прод .207: контейнеры colima
    // не маршрутизируют в LAN — только host.docker.internal; хост-мост
    // ru.home.station.glagol-bridge слушает 127.0.0.1:19648 → .48:1961).
    // Пусто (по умолчанию) — соединяемся прямо на ip станции, как в dev.
    glagolEndpoints: parseGlagolEndpoints(process.env.GLAGOL_ENDPOINTS ?? ""),
    // Канал yandex_service (play/pause/next/prev/громкость через существующий
    // glagol-мост, mcp/glagol.ts): off по умолчанию; Рубильник — убрать станцию
    // из списка (или очистить список) и перезапустить: lane сохраняется, фраза
    // получает прежний честный отказ, команды не уходят в другой lane.
    yandexServiceStations: (process.env.YANDEX_SERVICE_STATIONS ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    // Общий service deadline (§2.4): до 1500 connect/send + до 2500 readback.
    yandexServiceTimeoutMs: Math.max(1500, Number(process.env.YANDEX_SERVICE_TIMEOUT_MS ?? 4000) || 4000),
    // --- ЭТАП 2 lanes-mcp: MCP-хостинг владельца (file mode) ---
    // Глобальный рубильник MCP-хостинга (и file mode, и DB-режим): 0 —
    // инструменты не проецируются в промпт, соединений и watcher'а нет.
    mcpEnabled: process.env.MCP_ENABLED !== "0",
    // File mode (§3.1): канонический источник серверов — файл владельца
    // (формат см. docs/mcp-file-mode.md; secrets/agent/mcp-servers.yaml вне
    // git, режим как у остальных секретов). ПУСТО (default) — file mode
    // выключен, действует прежний DB/admin-режим без изменений.
    mcpServersFile: process.env.MCP_SERVERS_FILE ?? "",
    // Потолок MCP-инструментов в промпте одного хода (плюс per-server
    // max_tools в файле). Превышение: лишние не проецируются, имена видны
    // в диагностике (/admin/mcp/owner, audit mcp.registry).
    mcpMaxTools: Math.max(1, Math.min(50, Number(process.env.MCP_MAX_TOOLS ?? 20) || 20)),
};
export function assertBootConfig() {
    const missing = [];
    if (!config.litellmApiKey)
        missing.push("LITELLM_API_KEY");
    if (!config.adminToken)
        missing.push("AGENT_ADMIN_TOKEN");
    if (missing.length) {
        console.warn(`[config] WARNING: missing env: ${missing.join(", ")} — related features will fail`);
    }
}
