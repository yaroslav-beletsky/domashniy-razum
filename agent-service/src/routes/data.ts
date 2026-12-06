import { Router, type Request, type Response } from "express";
import { Readable } from "node:stream";
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { config } from "../config.js";
import { db, audit } from "../db.js";
import { requireStation, type AuthedStation } from "../auth.js";
import { runAgent } from "../loop/runner.js";
import { stripVoiceMedia } from '../loop/voice.js';
import { runOpenClawTurn } from "../loop/brain.js";
import { alfredHandle } from "../alfred/service.js";
import { handleDryRunRoute, matchesDryRunRoute, sendJson, sendSse } from "../dryrun-route.js";
import { handleMarker, isMarkerHit } from "../marker.js";
import { handleLanes, isLanesStation } from "../lanes/handler.js";
import { dispatchVoice } from '../voice/dispatch.js';
import { privateHomeQuestion } from '../home/guard.js';
import { getStationConfig } from "../station-config.js";
import type { AgentRow } from "../db.js";
import type { ChatMessage } from "../llm/litellm.js";
import { notify, redactSecrets } from '../notify/max.js';
import { auditVoiceTurn } from '../voice/turn-audit.js';
import { failedStage, selectedRoute, startModelCall, withVoiceTurn } from '../voice/realtime.js';
import { resolveVoiceWindow, type VoiceWindow } from '../voice/budget.js';
import { openVoiceResponse, type VoiceResponse } from '../voice/http-turn.js';
import { takeVoiceProbe } from '../voice/probe.js';

export const dataRouter = Router();

// Фолбэк после неудавшегося мозга: ниже этого остатка раннеру не хватает
// времени даже на один model-вызов с резервом финализации — отвечаем сами.
const FALLBACK_FLOOR_MS = 3_000;
// Честный короткий ответ, когда мозг съел почти весь бюджет хода: в окне
// станции, без ошибки и без бессмысленного прогона раннера.
const SHORT_BRAINFAIL_TEXT = 'Не успела ответить, повтори, пожалуйста';

const qAgentBySlug = db.prepare("SELECT * FROM agents WHERE slug = ?");
function routeAlert(req: Request, kind: string, details: string) {
  const authed = (req as any).authedStation as AuthedStation | undefined;
  notify({kind,station:authed?.station,agent:authed?.agent?.slug,details,dedupMs:kind==='route.upstream'?300_000:undefined,
    userText:req.body?.messages?.filter((m:any)=>m.role==='user').at(-1)?.content});
}
// Separate buckets: a noisy station cannot evict another station's event IDs.
const eventIds = new Map<number, Map<string, true>>();
dataRouter.post('/v1/station-events', requireStation, (req,res)=>{
  // Also protect installations that mount this router behind a larger JSON parser.
  if (Number(req.headers['content-length'] ?? 0) > 64 * 1024) {res.status(413).json({error:'event body exceeds 64kb'});return;}
  const events = req.body?.events;
  if(!Array.isArray(events) || events.length>20) {res.status(400).json({error:'events must be an array of up to 20 items'});return;}
  const {station,agent} = (req as any).authedStation as AuthedStation;
  const ids = eventIds.get(station.id) ?? new Map<string, true>();
  eventIds.set(station.id, ids);
  let accepted=0;
  for(const ev of events) {
    if(!ev || typeof ev.id!=='string' || !ev.id || ev.id.length>200 || typeof ev.type!=='string' || !/^[a-zA-Z0-9_.-]{1,80}$/.test(ev.type)) continue;
    // Structured details are deliberately not serialized (bounded plain text only).
    if(ev.details !== undefined && (typeof ev.details !== 'string' || Buffer.byteLength(ev.details) > 6000)) continue;
    const key=`${station.id}:${String(ev.id).slice(0,128)}`;
    if(ids.has(key)) continue;
    ids.set(key,true); if(ids.size>1000) ids.delete(ids.keys().next().value!);
    // ASR rejection/empty input and normal cancellations are microphone lifecycle,
    // not bridge failures (some firmware classifies all of them as "other").
    if(/SpottingRejectedError|NoSpeechDetectedError|SpotterRejected|Canceled|Cancelled|Interrupted/i.test(`${ev.error_class ?? ''} ${ev.details ?? ''}`)) continue;
    if(ev.type==='native_playback_status' && !ev.error_class) continue;
    if(ev.type==='iot_case_result' && ['sent','skipped'].includes(ev.error_class ?? ev.outcome)) continue;
    const details=redactSecrets(ev.details ?? '').slice(0,6000);
    const userText=redactSecrets(String(ev.user_text ?? '')).slice(0,2000);
    audit(`bridge.${ev.type}`,{id:ev.id,ts:ev.ts,error_class:ev.error_class,details,req_id:ev.req_id,buffered:!!ev.buffered,user_text:userText},station.id,agent?.id);
    notify({kind:`bridge.${ev.type}`,station,agent:agent?.slug,traceId:String(ev.req_id??''),userText,
      title:`Ошибка моста: ${ev.type}`,details:`${ev.error_class??''}\n${details}${ev.buffered?'\nДоставлено из буфера':''}`});
    accepted++;
  }
  res.json({ok:true,accepted});
});

dataRouter.get("/health", (_req, res) => {
  res.json({
    ok: true,
    service: "agent-service",
    uptime_s: Math.round(process.uptime()),
  });
});

dataRouter.get("/v1/models", requireStation, async (_req, res) => {
  try {
    const r = await fetch(`${config.litellmBaseUrl}/models`, {
      headers: { Authorization: `Bearer ${config.litellmApiKey}` },
    });
    const data: any = await r.json().catch(() => ({}));
    if(!r.ok) throw new Error(`models HTTP ${r.status}`);
    const agents = db.prepare("SELECT slug FROM agents ORDER BY id").all() as { slug: string }[];
    const list = [
      ...(Array.isArray(data.data) ? data.data : []),
      ...agents.map((a) => ({ id: `agent:${a.slug}`, object: "model", created: 0, owned_by: "agent-service" })),
    ];
    res.json({ object: "list", data: list });
  } catch (e) {
    routeAlert(_req,'route.upstream',`models: ${String(e)}`);
    res.status(502).json({ error: { message: 'Список моделей временно недоступен', type: "upstream_error" } });
  }
});

async function proxyToLiteLLM(req: Request, res: Response) {
  const body = { ...req.body, stream: !!req.body?.stream };
  const t0 = Date.now();
  selectedRoute('litellm');
  const request = JSON.stringify(body);
  const modelDone = startModelCall('litellm');
  try {
    const r = await fetch(`${config.litellmBaseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${config.litellmApiKey}`,
      },
      body: request,
    });
    if (!r.ok || !r.body) {
      if(r.status>=500) routeAlert(req,'route.upstream',`chat completions HTTP ${r.status}`);
      const text = await r.text().catch(() => "");
      modelDone(false);
      audit('proxy.error', { status: r.status, details: redactSecrets(text).slice(0,500) });
      res.status(r.status).json({ error: { message: 'Сервис моделей временно недоступен', type: "upstream_error" } });
      return;
    }
    res.status(r.status);
    res.setHeader("Content-Type", r.headers.get("content-type") ?? "application/json");
    const stream = Readable.fromWeb(r.body as any);
    stream.once('end', () => modelDone(true));
    res.on("finish", () => {
      audit("proxy", { ms: Date.now() - t0, stream: body.stream });
    });
    await pipeline(stream, res);
  } catch (e) {
    modelDone(false);
    routeAlert(req,'route.upstream',`chat completions: ${String(e)}`);
    if (!res.headersSent && !res.destroyed) {
      res.status(502).json({ error: { message: 'Сервис моделей временно недоступен', type: "upstream_error" } });
    }
  }
}

dataRouter.post("/v1/chat/completions", requireStation, (req, res, next) => {
  const startedAt = Date.now();
  const { station } = (req as any).authedStation as AuthedStation;
  const lastUser = Array.isArray(req.body?.messages)
    ? req.body.messages.findLast((m: any) => m?.role === 'user') : undefined;
  const run = () => handleChat(req, res, startedAt).catch((err) => {
    failedStage('internal_error');
    if (res.destroyed || res.writableEnded) return;
    if (res.headersSent) res.destroy();
    else next(err);
  });
  if (typeof lastUser?.content === 'string' && lastUser.content.trim()) void withVoiceTurn(station.id, res, run);
  else void run();
});

async function handleChat(req: Request, res: Response, turnT0: number) {
  const model: string = req.body?.model ?? "";
  const authed = (req as any).authedStation as AuthedStation;

  if (!model.startsWith("agent:")) {
    // Transparent proxy: panel/bridge model choice keeps working unchanged
    return proxyToLiteLLM(req, res);
  }

  const slug = model.slice("agent:".length);
  const agent = qAgentBySlug.get(slug) as AgentRow | undefined;
  if (!agent) {
    failedStage('route_rejected');
    routeAlert(req,'route.error',`unknown agent: ${slug}`);
    res.status(404).json({ error: { message: `agent not found: ${slug}`, type: "not_found" } });
    return;
  }
  if (!authed.agent || authed.agent.id !== agent.id) {
    failedStage('route_rejected');
    routeAlert(req,'route.error',`station bound to another/no agent; requested ${slug}`);
    res.status(403).json({
      error: { message: `station is bound to another agent (or none)`, type: "forbidden" },
    });
    return;
  }

  const messages = (req.body?.messages ?? []) as ChatMessage[];
  const wantStream = !!req.body?.stream;
  const window = resolveVoiceWindow(authed.station.id, turnT0);
  const lastUser = Array.isArray(messages) ? messages.filter((m) => m?.role === 'user').at(-1)?.content : undefined;
  const probe = takeVoiceProbe(authed.station.id, lastUser);
  const voice = openVoiceResponse(res, authed.station.id, agent.id, window, probe);
  if (!voice.canReply()) return;
  if (probe) {
    selectedRoute('local');
    const attempt = probe.attempt;
    try { await sleep(Math.max(0, turnT0 + attempt.delay_s * 1000 - Date.now()), undefined, { signal: voice.signal }); }
    catch (e) { if (voice.signal.aborted) return; throw e; }
    const send = wantStream ? sendSse : sendJson;
    send(res, model, `Номер ${attempt.attempt_no}.${attempt.last_attempt ? ' Проверка закончена.' : ''}`, { voice_probe: attempt });
    return;
  }
  if (typeof lastUser === 'string' && privateHomeQuestion(lastUser)) {
    await handleUnified(req, res, { model, wantStream, authed, agent, window, voice });
    return;
  }

  // Marker-only режим (opt-in, off по умолчанию): РОВНО одна точная
  // нормализованная фраза для одной привязки станция+агент реально уходит на
  // фиксированный upstream .207 (он пишет trace и отвечает). ВСЕ несовпадения
  // остаются на прежнем пути без изменений — до dry_run маршрута, Alfred и
  // раннера доходят только не-маркерные запросы.
  if (isMarkerHit(req.body, authed.station.device, agent.slug)) {
    selectedRoute('marker');
    await handleMarker(req, res, { model, wantStream, authed });
    return;
  }

  // Адресный тестовый dry_run маршрут (opt-in, off по умолчанию): ровно одна
  // привязка станции к агенту уходит в изолированный HTTP dry_run обработчик
  // (фиксированный upstream, ключ из секрета, таймаут, нейтральная фраза при
  // ошибке, никакого fallback в раннер). До Alfred и до раннера; прочие
  // станции/модели маршрут не затрагивает.
  if (matchesDryRunRoute(authed.station.device, agent.slug)) {
    selectedRoute('dry_run');
    await handleDryRunRoute(req, res, { model, wantStream, authed });
    return;
  }

  // Единый диспетчер (.207): все авторизованные колонки идут одним маршрутом,
  // различаются только комната и голос. Включается HOME_DISPATCH=1. Дом
  // решается по каталогу HA, музыка — явным сервисным интентом, остальное —
  // OpenClaw без тихого запасного пути. Per-station рубильники не участвуют.
  if (process.env.HOME_DISPATCH === '1') {
    await handleUnified(req, res, { model, wantStream, authed, agent, window, voice });
    return;
  }

  // Снимок настроек станции на этот ход: неизменяемый. Сохранение новой
  // ревизии из панели начатый ход не переключает — он доезжает на своей.
  const turnConfig = getStationConfig(authed.station);

  // Lane хода (ЭТАП 2 lanes-mcp): заполняется классификатором ниже; undefined
  // = классификатор выключен для станции. Мозг проецирует MCP-инструменты
  // ТОЛЬКО при lane='general' (§1.5): home/yandex_service MCP не видят.
  let lane: string | undefined;

  // 0) Lanes-классификатор (ЭТАП 1 lanes-mcp, opt-in, off по умолчанию):
  // детерминированные словари ДО Альфреда и мозга. Активен только для
  // станций из LANES_CLASSIFIER_STATIONS: clarify → короткий вопрос без
  // исполнения; yandex_service → фасад на glagol-мосту (только для станций
  // из YANDEX_SERVICE_STATIONS, иначе прежний путь); home/general → прежний
  // путь без изменений. Время хода входит в общий бюджет turnT0.
  if (isLanesStation(authed.station, turnConfig)) {
    const lanes = await handleLanes(req, res, { model, wantStream, authed, config: turnConfig });
    if (lanes.handled || !voice.canReply()) return;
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
  const mutations: 'allow' | 'block' =
    authed.station.alfred_mode === 'dry_run' ? 'block' : 'allow';

  // 1) Альфред первым: распознал — исполнил, ответ короткий, мозг не зовём.
  const alfred = await alfredHandle({ station: authed.station, text: String(lastUserText) });
  if (!voice.canReply()) return;
  if (alfred.handled && alfred.text) {
    const content = stripVoiceMedia(alfred.text);
    selectedRoute('alfred');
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
      answer: content,
      outcome: alfred.decision?.kind === 'answer' ? alfred.decision.outcome : alfred.decision?.kind === 'clarify' ? 'clarify' : 'no_op',
      route: 'alfred',
      ms: Date.now() - turnT0,
    });
    if (wantStream) {
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      const send = (chunk: any) => res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      send({
        id, object: 'chat.completion.chunk', created, model,
        choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }],
      });
      send({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
      res.write('data: [DONE]\n\n');
      res.end();
    } else {
      res.json({
        id, object: 'chat.completion', created, model,
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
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
  let brain: 'legacy' | 'openclaw' | 'legacy_fallback' = 'legacy';
  let result: Awaited<ReturnType<typeof runAgent>> | undefined;
  // Диагностика Половины 2: какие инструменты выполнил OpenClaw-ход.
  let ocTools: { name: string; outcome?: string; ms: number }[] | undefined;
  let ocMutated = false;
  // Сбой мозга ДО записи — основание для фолбэка ниже (после записи — нет).
  let brainFail: { reason?: string; msTotal: number } | undefined;
  let sharedFailed = false;

  if (authed.station.brain === 'openclaw' && config.openClawEnabled) {
    selectedRoute('openclaw');
    const why =
      alfred.reason ??
      (alfred.mode === 'off'
        ? 'alfred_off'
        : alfred.mode === 'shadow'
          ? 'alfred_shadow'
          : 'unrecognized');
    audit(
      'brain.escalate',
      { reason: why, alfred_mode: alfred.mode, alfred_ms: alfred.ms, text: String(lastUserText).slice(0, 80) },
      authed.station.id,
      agent.id,
    );
    const oc = await runOpenClawTurn({
      agent,
      station: authed.station,
      messages,
      mutations,
      voiceWindow: window,
      signal: voice.signal,
      lane,
      configSnap: turnConfig,
    });
    if (oc.deadline) voice.deadline('gateway');
    if (!voice.canReply()) return;
    if (!oc.ok) failedStage('backend_unavailable');
    if (oc.ok) {
      brain = 'openclaw';
      ocTools = oc.tools;
      ocMutated = oc.mutated ?? false;
      result = {
        content: oc.content!,
        msTotal: oc.msTotal,
        rounds: oc.rounds ?? 1,
        fallbackUsed: false,
        overheadMs: 0,
        finish: oc.finish,
      };
    } else if (oc.mutated) {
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
    } else if (config.openClawSharedAgent) {
      brain = 'openclaw';
      sharedFailed = true;
      result = { content: SHORT_BRAINFAIL_TEXT, msTotal: oc.msTotal, rounds: 0, fallbackUsed: false, overheadMs: 0, finish: 'answer' };
    } else {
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
      const spent = Date.now() - turnT0;
      const left = window.deadlineAt - Date.now();
      if (left < FALLBACK_FLOOR_MS) {
        selectedRoute('local');
        // Раннеру не хватило бы времени на model-вызов: честный короткий
        // ответ СЕЙЧАС, в окне станции, — а не ошибка после её таймаута.
        audit(
          'brain.fallback',
          { reason: brainFail.reason?.slice(0, 300), ms: brainFail.msTotal, note: 'short_answer', left_ms: left },
          authed.station.id,
          agent.id,
        );
        result = {
          content: SHORT_BRAINFAIL_TEXT,
          msTotal: spent,
          rounds: 0,
          fallbackUsed: false,
          overheadMs: 0,
          finish: 'answer',
        };
      } else {
        selectedRoute('legacy');
        audit('brain.fallback', { reason: brainFail.reason?.slice(0, 300), ms: brainFail.msTotal, left_ms: left }, authed.station.id, agent.id);
        result = await runAgent({
          agent,
          station: authed.station,
          messages,
          mutations,
          voiceDeadlineAt: window.deadlineAt,
          signal: voice.signal,
        });
        result.msTotal += brainFail.msTotal;
        result.overheadMs += brainFail.msTotal;
      }
    } else {
      selectedRoute('legacy');
      result = await runAgent({
        agent,
        station: authed.station,
        messages,
        // Dry_run fail-closed: любой passthrough Alfred (отрицание, низкая
        // уверенность, составная команда, недоступный каталог) идёт в раннер
        // БЕЗ права мутаций. off/shadow — как раньше.
        mutations,
        voiceDeadlineAt: window.deadlineAt,
        signal: voice.signal,
      });
    }
  }

  if (!voice.canReply()) return;
  result.content = stripVoiceMedia(result.content);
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
      outcome: sharedFailed || brain === 'legacy_fallback' ? 'unavailable' : 'executed',
      route: brain,
      lane,
      tools: ocTools?.map((t) => t.name),
      model: agent.model,
      fallback: result.fallbackUsed,
      ms: Date.now() - turnT0,
    });
  }

  const id = `chatcmpl-${Date.now().toString(36)}`;
  if (result.finish === 'error' || result.finish === 'budget') failedStage('backend_unavailable');
  if (wantStream) {
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    const send = (chunk: any) => res.write(`data: ${JSON.stringify(chunk)}\n\n`);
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
  } else {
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
}

/**
 * Один маршрут для всех колонок. Комната берётся из привязки станции и только
 * сужает выбор, когда фраза сама комнату не назвала. Музыка не уходит в дом и
 * не зовёт мост заново: это явный сервисный интент прежнего фасада. Всё
 * остальное — OpenClaw; если он не ответил и записи не было, честный отказ,
 * а не тихий legacy и не чужая модель.
 */
async function handleUnified(
  req: Request,
  res: Response,
  opts: { model: string; wantStream: boolean; authed: AuthedStation; agent: AgentRow; window: VoiceWindow; voice: VoiceResponse },
): Promise<void> {
  const { authed, agent, window, voice } = opts;
  const messages = (req.body?.messages ?? []) as ChatMessage[];
  const text = String(messages.filter((m) => m.role === 'user').at(-1)?.content ?? '');
  const reply = (content: string, meta: Record<string, unknown>) => {
    if (!voice.canReply()) return;
    const id = `chatcmpl-${Date.now().toString(36)}`;
    const created = Math.floor(Date.now() / 1000);
    if (opts.wantStream) {
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      const send = (chunk: unknown) => res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      send({ id, object: 'chat.completion.chunk', created, model: opts.model, choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }] });
      send({ id, object: 'chat.completion.chunk', created, model: opts.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    res.json({
      id, object: 'chat.completion', created, model: opts.model,
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      agent_meta: { route: 'unified', ...meta },
    });
  };
  const deliveryId = req.get('Idempotency-Key');
  const operationId = deliveryId && /^[a-zA-Z0-9_-]{1,64}$/.test(deliveryId) ? `station-${authed.station.id}-${deliveryId}` : undefined;
  const result = await dispatchVoice(agent, authed.station, text, window, voice.signal, operationId);
  if (['not_sent', 'failed', 'unconfirmed'].includes(result.outcome)) failedStage('backend_unavailable');
  reply(stripVoiceMedia(result.text), { outcome: result.outcome, operation_id: result.operation_id });
}
