import { Router } from "express";
import { Readable } from "node:stream";
import { config } from "../config.js";
import { db, audit } from "../db.js";
import { requireStation } from "../auth.js";
import { runAgent, HARD_VOICE_DEADLINE_MS } from "../loop/runner.js";
import { runOpenClawTurn } from "../loop/brain.js";
import { alfredHandle } from "../alfred/service.js";
import { handleDryRunRoute, matchesDryRunRoute, sendJson, sendSse } from "../dryrun-route.js";
import { handleMarker, isMarkerHit } from "../marker.js";
import { handleLanes, isLanesStation } from "../lanes/handler.js";
import { getStationConfig } from "../station-config.js";
import { notify, redactSecrets } from '../notify/max.js';
import { auditVoiceTurn } from '../voice/turn-audit.js';
import { dispatchVoice } from '../voice/dispatch.js';
export const dataRouter = Router();
// Фолбэк после неудавшегося мозга: ниже этого остатка раннеру не хватает
// времени даже на один model-вызов с резервом финализации — отвечаем сами.
const FALLBACK_FLOOR_MS = 3_000;
// Честный короткий ответ, когда мозг съел почти весь бюджет хода: в окне
// станции, без ошибки и без бессмысленного прогона раннера.
const SHORT_BRAINFAIL_TEXT = 'Не успела ответить, повтори, пожалуйста';
const qAgentBySlug = db.prepare("SELECT * FROM agents WHERE slug = ?");
function routeAlert(req, kind, details) {
    const authed = req.authedStation;
    notify({ kind, station: authed?.station, agent: authed?.agent?.slug, details, dedupMs: kind === 'route.upstream' ? 300_000 : undefined,
        userText: req.body?.messages?.filter((m) => m.role === 'user').at(-1)?.content });
}
// Separate buckets: a noisy station cannot evict another station's event IDs.
const eventIds = new Map();
dataRouter.post('/v1/station-events', requireStation, (req, res) => {
    // Also protect installations that mount this router behind a larger JSON parser.
    if (Number(req.headers['content-length'] ?? 0) > 64 * 1024) {
        res.status(413).json({ error: 'event body exceeds 64kb' });
        return;
    }
    const events = req.body?.events;
    if (!Array.isArray(events) || events.length > 20) {
        res.status(400).json({ error: 'events must be an array of up to 20 items' });
        return;
    }
    const { station, agent } = req.authedStation;
    const ids = eventIds.get(station.id) ?? new Map();
    eventIds.set(station.id, ids);
    let accepted = 0;
    for (const ev of events) {
        if (!ev || typeof ev.id !== 'string' || !ev.id || ev.id.length > 200 || typeof ev.type !== 'string' || !/^[a-zA-Z0-9_.-]{1,80}$/.test(ev.type))
            continue;
        // Structured details are deliberately not serialized (bounded plain text only).
        if (ev.details !== undefined && (typeof ev.details !== 'string' || Buffer.byteLength(ev.details) > 6000))
            continue;
        const key = `${station.id}:${String(ev.id).slice(0, 128)}`;
        if (ids.has(key))
            continue;
        ids.set(key, true);
        if (ids.size > 1000)
            ids.delete(ids.keys().next().value);
        // ASR rejection/empty input and normal cancellations are microphone lifecycle,
        // not bridge failures (some firmware classifies all of them as "other").
        if (/SpottingRejectedError|NoSpeechDetectedError|SpotterRejected|Canceled|Cancelled|Interrupted/i.test(`${ev.error_class ?? ''} ${ev.details ?? ''}`))
            continue;
        if (ev.type === 'native_playback_status' && !ev.error_class)
            continue;
        if (ev.type === 'iot_case_result' && ['sent', 'skipped'].includes(ev.error_class ?? ev.outcome))
            continue;
        const details = redactSecrets(ev.details ?? '').slice(0, 6000);
        const userText = redactSecrets(String(ev.user_text ?? '')).slice(0, 2000);
        audit(`bridge.${ev.type}`, { id: ev.id, ts: ev.ts, error_class: ev.error_class, details, req_id: ev.req_id, buffered: !!ev.buffered, user_text: userText }, station.id, agent?.id);
        notify({ kind: `bridge.${ev.type}`, station, agent: agent?.slug, traceId: String(ev.req_id ?? ''), userText,
            title: `Ошибка моста: ${ev.type}`, details: `${ev.error_class ?? ''}\n${details}${ev.buffered ? '\nДоставлено из буфера' : ''}` });
        accepted++;
    }
    res.json({ ok: true, accepted });
});
dataRouter.get("/health", (_req, res) => {
    res.json({
        ok: true,
        service: "agent-service",
        uptime_s: Math.round(process.uptime()),
        litellm: config.litellmBaseUrl,
    });
});
dataRouter.get("/v1/models", requireStation, async (_req, res) => {
    try {
        const r = await fetch(`${config.litellmBaseUrl}/models`, {
            headers: { Authorization: `Bearer ${config.litellmApiKey}` },
        });
        const data = await r.json().catch(() => ({}));
        if (!r.ok)
            throw new Error(`models HTTP ${r.status}`);
        const agents = db.prepare("SELECT slug FROM agents ORDER BY id").all();
        const list = [
            ...(Array.isArray(data.data) ? data.data : []),
            ...agents.map((a) => ({ id: `agent:${a.slug}`, object: "model", created: 0, owned_by: "agent-service" })),
        ];
        res.json({ object: "list", data: list });
    }
    catch (e) {
        routeAlert(_req, 'route.upstream', `models: ${String(e)}`);
        res.status(502).json({ error: { message: 'Список моделей временно недоступен', type: "upstream_error" } });
    }
});
async function proxyToLiteLLM(req, res) {
    const body = { ...req.body, stream: !!req.body?.stream };
    const t0 = Date.now();
    try {
        const r = await fetch(`${config.litellmBaseUrl}/chat/completions`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${config.litellmApiKey}`,
            },
            body: JSON.stringify(body),
        });
        if (!r.ok || !r.body) {
            if (r.status >= 500)
                routeAlert(req, 'route.upstream', `chat completions HTTP ${r.status}`);
            const text = await r.text().catch(() => "");
            audit('proxy.error', { status: r.status, details: redactSecrets(text).slice(0, 500) });
            res.status(r.status).json({ error: { message: 'Сервис моделей временно недоступен', type: "upstream_error" } });
            return;
        }
        res.status(r.status);
        res.setHeader("Content-Type", r.headers.get("content-type") ?? "application/json");
        Readable.fromWeb(r.body).pipe(res);
        res.on("finish", () => {
            audit("proxy", { ms: Date.now() - t0, stream: body.stream });
        });
    }
    catch (e) {
        routeAlert(req, 'route.upstream', `chat completions: ${String(e)}`);
        res.status(502).json({ error: { message: 'Сервис моделей временно недоступен', type: "upstream_error" } });
    }
}
dataRouter.post("/v1/chat/completions", requireStation, async (req, res) => {
    const model = req.body?.model ?? "";
    const authed = req.authedStation;
    if (!model.startsWith("agent:")) {
        // Transparent proxy: panel/bridge model choice keeps working unchanged
        return proxyToLiteLLM(req, res);
    }
    const slug = model.slice("agent:".length);
    const agent = qAgentBySlug.get(slug);
    if (!agent) {
        routeAlert(req, 'route.error', `unknown agent: ${slug}`);
        res.status(404).json({ error: { message: `agent not found: ${slug}`, type: "not_found" } });
        return;
    }
    if (!authed.agent || authed.agent.id !== agent.id) {
        routeAlert(req, 'route.error', `station bound to another/no agent; requested ${slug}`);
        res.status(403).json({
            error: { message: `station is bound to another agent (or none)`, type: "forbidden" },
        });
        return;
    }
    const messages = (req.body?.messages ?? []);
    const wantStream = !!req.body?.stream;
    // Marker-only режим (opt-in, off по умолчанию): РОВНО одна точная
    // нормализованная фраза для одной привязки станция+агент реально уходит на
    // фиксированный upstream .207 (он пишет trace и отвечает). ВСЕ несовпадения
    // остаются на прежнем пути без изменений — до dry_run маршрута, Alfred и
    // раннера доходят только не-маркерные запросы.
    if (isMarkerHit(req.body, authed.station.device, agent.slug)) {
        await handleMarker(req, res, { model, wantStream, authed });
        return;
    }
    // Адресный тестовый dry_run маршрут (opt-in, off по умолчанию): ровно одна
    // привязка станции к агенту уходит в изолированный HTTP dry_run обработчик
    // (фиксированный upstream, ключ из секрета, таймаут, нейтральная фраза при
    // ошибке, никакого fallback в раннер). До Alfred и до раннера; прочие
    // станции/модели маршрут не затрагивает.
    if (matchesDryRunRoute(authed.station.device, agent.slug)) {
        await handleDryRunRoute(req, res, { model, wantStream, authed });
        return;
    }
    // Единый диспетчер (.207): все авторизованные колонки идут одним маршрутом,
    // различаются только комната и голос. Включается HOME_DISPATCH=1. Дом
    // решается по каталогу HA, музыка — явным сервисным интентом, остальное —
    // OpenClaw без тихого запасного пути. Per-station рубильники не участвуют.
    if (process.env.HOME_DISPATCH === '1') {
        const startedAt = Date.now();
        const { station } = authed;
        const result = await dispatchVoice(agent, station, messages, startedAt).catch((e) => {
            routeAlert(req, 'route.error', `unified: ${String(e)}`);
            return { route: 'refused', outcome: 'unavailable', text: 'Не получилось подтвердить результат.', extra: undefined };
        });
        const { route, outcome, text, extra } = result;
        const heard = String(messages.filter(m => m.role === 'user').at(-1)?.content ?? '');
        const ms = Date.now() - startedAt;
        auditVoiceTurn({ station, agentId: agent.id, heard, answer: text, outcome, route, ms });
        audit('dispatch.turn', { route, outcome, ms, ...extra }, station.id, agent.id);
        (wantStream ? sendSse : sendJson)(res, model, text, { route: 'unified', outcome, ...extra });
        return;
    }
    // Один бюджет на весь ход: станция держит голосовое окно ~15 с от конца
    // фразы, наш дедлайн — min(budget_ms, 12 с) + резерв финализации. Все
    // части хода (Lanes → Альфред → мозг → фолбэк) делят ЭТОТ дедлайн от turnT0.
    const turnT0 = Date.now();
    // Снимок настроек станции на этот ход: неизменяемый. Сохранение новой
    // ревизии из панели начатый ход не переключает — он доезжает на своей.
    const turnConfig = getStationConfig(authed.station);
    // Lane хода (ЭТАП 2 lanes-mcp): заполняется классификатором ниже; undefined
    // = классификатор выключен для станции. Мозг проецирует MCP-инструменты
    // ТОЛЬКО при lane='general' (§1.5): home/yandex_service MCP не видят.
    let lane;
    // 0) Lanes-классификатор (ЭТАП 1 lanes-mcp, opt-in, off по умолчанию):
    // детерминированные словари ДО Альфреда и мозга. Активен только для
    // станций из LANES_CLASSIFIER_STATIONS: clarify → короткий вопрос без
    // исполнения; yandex_service → фасад на glagol-мосту (только для станций
    // из YANDEX_SERVICE_STATIONS, иначе прежний путь); home/general → прежний
    // путь без изменений. Время хода входит в общий бюджет turnT0.
    if (isLanesStation(authed.station, turnConfig)) {
        const lanes = await handleLanes(req, res, { model, wantStream, authed, config: turnConfig });
        if (lanes.handled)
            return;
        lane = lanes.lane;
    }
    // Порядок путей (владелец, 26.11.2026, «Альфред первый, мозг — эскалация»):
    //  1) Alfred fast path ПЕРВЫМ (как до правок): распознал домашнее намерение —
    //     исполняет сам (~2 с), OpenClaw не зовётся. Fast path не расширяется.
    //  2) Не распознал / нет цели / нужен разбор (handled=false) — ход
    //     эскалируется в мозг OpenClaw (brain + tools); эскалация помечается
    //     в аудите brain.escalate (почему Альфред не справился).
    //  3) Одна мутация за ход: handled=false у Альфреда структурно означает,
    //     что записи не было вовсе (любой исход live-исполнения — handled-ответ:
    //     executed / unconfirmed / unavailable / no_op; неопределённый исход
    //     Альфред закрывает честным текстом сам, повторного исполнения нет).
    //     Поэтому мозг на эскалации не может стать второй мутацией хода и не
    //     переигрывает неопределённый исход. После начала записи в самом
    //     мозге — повторных прогонов нет (§3.9).
    //  4) brain='legacy' — как до правок: fast path → legacy-раннер.
    // Служебные dry_run/marker-маршруты выше по коду не затронуты.
    const lastUserText = messages.filter((m) => m.role === 'user').at(-1)?.content ?? '';
    const mutations = authed.station.alfred_mode === 'dry_run' ? 'block' : 'allow';
    // 1) Альфред первым: распознал — исполнил, ответ короткий, мозг не зовём.
    const alfred = await alfredHandle({ station: authed.station, text: String(lastUserText) });
    if (alfred.handled && alfred.text) {
        const id = `chatcmpl-${Date.now().toString(36)}`;
        const created = Math.floor(Date.now() / 1000);
        const meta = {
            alfred: {
                mode: alfred.mode,
                ms: alfred.ms,
                decision: alfred.decision?.kind ?? 'none',
                outcome: alfred.decision?.kind === 'answer' ? alfred.decision.outcome : undefined,
            },
        };
        auditVoiceTurn({
            station: authed.station,
            agentId: agent.id,
            heard: String(lastUserText),
            answer: alfred.text,
            outcome: alfred.decision?.kind === 'answer' ? alfred.decision.outcome : alfred.decision?.kind === 'clarify' ? 'clarify' : 'no_op',
            route: 'alfred',
            ms: Date.now() - turnT0,
        });
        if (wantStream) {
            res.setHeader('Content-Type', 'text/event-stream');
            res.setHeader('Cache-Control', 'no-cache');
            res.setHeader('Connection', 'keep-alive');
            const send = (chunk) => res.write(`data: ${JSON.stringify(chunk)}\n\n`);
            send({
                id, object: 'chat.completion.chunk', created, model,
                choices: [{ index: 0, delta: { role: 'assistant', content: alfred.text }, finish_reason: null }],
            });
            send({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
            res.write('data: [DONE]\n\n');
            res.end();
        }
        else {
            res.json({
                id, object: 'chat.completion', created, model,
                choices: [{ index: 0, message: { role: 'assistant', content: alfred.text }, finish_reason: 'stop' }],
                usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
                agent_meta: meta,
            });
        }
        return;
    }
    // 2) Альфред не справился (handled=false — записи не было) → мозг.
    //    Только для openclaw-станций; помечаем в аудите, ПОЧЕМУ ход ушёл
    //    в мозг: reason Альфреда (passthrough/ошибка распознавания) либо
    //    выключенный/теневой режим Альфреда на этой станции.
    let brain = 'legacy';
    let result;
    // Диагностика Половины 2: какие инструменты выполнил OpenClaw-ход.
    let ocTools;
    let ocMutated = false;
    // Сбой мозга ДО записи — основание для фолбэка ниже (после записи — нет).
    let brainFail;
    if (authed.station.brain === 'openclaw' && config.openClawEnabled) {
        const why = alfred.reason ??
            (alfred.mode === 'off'
                ? 'alfred_off'
                : alfred.mode === 'shadow'
                    ? 'alfred_shadow'
                    : 'unrecognized');
        audit('brain.escalate', { reason: why, alfred_mode: alfred.mode, alfred_ms: alfred.ms, text: String(lastUserText).slice(0, 80) }, authed.station.id, agent.id);
        const oc = await runOpenClawTurn({
            agent,
            station: authed.station,
            messages,
            mutations,
            turnStartedAt: turnT0,
            lane,
            configSnap: turnConfig,
        });
        if (oc.ok) {
            brain = 'openclaw';
            ocTools = oc.tools;
            ocMutated = oc.mutated ?? false;
            result = {
                content: oc.content,
                msTotal: oc.msTotal,
                rounds: oc.rounds ?? 1,
                fallbackUsed: false,
                overheadMs: 0,
                finish: oc.finish,
            };
        }
        else if (oc.mutated) {
            // Начата запись — повторный прогон через legacy/fast path запрещён
            // (§3.9): честный ответ по фактическому tool result, даже если OpenClaw упал.
            brain = 'openclaw';
            ocTools = oc.tools;
            ocMutated = true;
            audit('brain.no_fallback_after_mutation', { reason: oc.reason?.slice(0, 200), ms: oc.msTotal, tools: oc.tools ?? [] }, authed.station.id, agent.id);
            result = {
                content: oc.content ?? 'Команда отправлена, результат неизвестен',
                msTotal: oc.msTotal,
                rounds: oc.rounds ?? 1,
                fallbackUsed: false,
                overheadMs: 0,
                finish: 'answer',
            };
        }
        else {
            // Мозг не ответил и записи не было: legacy-раннер остаётся доступен.
            // Время неудавшегося хода не должно исчезать из метрик.
            brainFail = { reason: oc.reason, msTotal: oc.msTotal };
        }
    }
    // 3/4) Последний фолбэк — прежний legacy-раннер (для openclaw — только
    // если мозг упал ДО записи; честный ms_total с ценой неудавшегося мозга).
    if (!result) {
        if (brainFail) {
            brain = 'legacy_fallback';
            // Бюджет хода ОДИН: фолбэк наследует ОСТАТОК после мозга, а не свежие
            // 12 с. Иначе 9.2 с (мозг) + 7.4 с (раннер) = 16.6 с > окно станции
            // → vins timeout 15000 мс → станция закрывает сессию, ответ приходит
            // в мёртвую сессию, а карточка «Ошибка моста» подменяет его
            // (инцидент 26.11.2026, trace 7fc5a3cb).
            const turnBudget = Math.min(agent.budget_ms, HARD_VOICE_DEADLINE_MS);
            const spent = Date.now() - turnT0;
            const left = turnBudget - spent;
            if (left < FALLBACK_FLOOR_MS) {
                // Раннеру не хватило бы времени на model-вызов: честный короткий
                // ответ СЕЙЧАС, в окне станции, — а не ошибка после её таймаута.
                audit('brain.fallback', { reason: brainFail.reason?.slice(0, 300), ms: brainFail.msTotal, note: 'short_answer', left_ms: left }, authed.station.id, agent.id);
                result = {
                    content: SHORT_BRAINFAIL_TEXT,
                    msTotal: spent,
                    rounds: 0,
                    fallbackUsed: false,
                    overheadMs: 0,
                    finish: 'answer',
                };
            }
            else {
                audit('brain.fallback', { reason: brainFail.reason?.slice(0, 300), ms: brainFail.msTotal, left_ms: left }, authed.station.id, agent.id);
                result = await runAgent({
                    agent,
                    station: authed.station,
                    messages,
                    mutations,
                    budgetMs: left,
                });
                result.msTotal += brainFail.msTotal;
                result.overheadMs += brainFail.msTotal;
            }
        }
        else {
            result = await runAgent({
                agent,
                station: authed.station,
                messages,
                // Dry_run fail-closed: любой passthrough Alfred (отрицание, низкая
                // уверенность, составная команда, недоступный каталог) идёт в раннер
                // БЕЗ права мутаций. off/shadow — как раньше.
                mutations,
            });
        }
    }
    // OpenClaw-путь раньше не писал ни ASR, ни финальный ответ — только
    // brain.escalate с обрезкой до 80. Здесь одна пара voice.asr + voice.final
    // на ход: текст реплики и озвученный ответ, без промпта и секретов.
    // Legacy-раннер пишет свою пару сам (agent.final) — не дублируем.
    if (brain !== 'legacy') {
        auditVoiceTurn({
            station: authed.station,
            agentId: agent.id,
            heard: String(lastUserText),
            answer: result.content,
            outcome: brain === 'legacy_fallback' ? 'unavailable' : 'executed',
            route: brain,
            lane,
            tools: ocTools?.map((t) => t.name),
            model: agent.model,
            fallback: result.fallbackUsed,
            ms: Date.now() - turnT0,
        });
    }
    const id = `chatcmpl-${Date.now().toString(36)}`;
    if (wantStream) {
        res.setHeader("Content-Type", "text/event-stream");
        res.setHeader("Cache-Control", "no-cache");
        res.setHeader("Connection", "keep-alive");
        const send = (chunk) => res.write(`data: ${JSON.stringify(chunk)}\n\n`);
        send({
            id,
            object: "chat.completion.chunk",
            created: Math.floor(Date.now() / 1000),
            model,
            choices: [{ index: 0, delta: { role: "assistant", content: result.content }, finish_reason: null }],
        });
        send({
            id,
            object: "chat.completion.chunk",
            created: Math.floor(Date.now() / 1000),
            model,
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        });
        res.write("data: [DONE]\n\n");
        res.end();
    }
    else {
        res.json({
            id,
            object: "chat.completion",
            created: Math.floor(Date.now() / 1000),
            model,
            choices: [
                { index: 0, message: { role: "assistant", content: result.content }, finish_reason: "stop" },
            ],
            usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
            agent_meta: {
                ms_total: result.msTotal,
                rounds: result.rounds,
                fallback_used: result.fallbackUsed,
                overhead_ms: result.overheadMs,
                finish: result.finish,
                brain,
                ...(ocTools ? { tools: ocTools } : {}),
                ...(ocMutated ? { mutated: true } : {}),
            },
        });
    }
});
