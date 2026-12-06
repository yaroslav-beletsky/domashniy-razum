// Model-facade: единственный путь инференса OpenClaw → LiteLLM.
// Монтируется на /internal/openclaw (внешний путь /internal/openclaw/v1/chat/
// completions — его же указывает провайдер в конфиге OpenClaw как baseUrl).
//
// Контракт (openclaw-control-plane.md §1, §5.1):
//  - OpenClaw видит только alias 'station/<agent_slug>'. Alias валиден, лишь
//    когда к агенту привязана станция с brain='openclaw' — иначе 403
//    (откат пилота выключает facade вместе с маршрутом, без двойных ключей);
//  - произвольный model override ('agent:...' и прочие) отклоняется —
//    рекурсии в runAgent нет, facade сам ходит в llm/litellm.ts;
//  - primary/fallback модель подставляет facade из конфига агента;
//  - POLICY_PROMPT добавляется к каждому model-запросу (если ещё не приехала
//    в сообщениях вместе с персоной) — персона её заменить не может;
//  - tools ПОПАДАЮТ в модель как есть (Половина 2): gateway вкладывает свои
//    мета-инструменты agent-loop (dispatch_action/tool_describe/tool_search),
//    через них модель вызывает клиентские инструменты реестра. Исполнения
//    из OpenClaw по-прежнему нет: client tools исполняет только brain router
//    в agent-service. Имена tools — в audit;
//  - MCP lane-гейт (fail-closed): родные MCP-тулзы гейтвея (bundle-mcp)
//    видны только ходам lane general — brain кладёт в system маркер
//    [station-lane: <lane>]; без маркера или не-general MCP-тулзы
//    вырезаются из tools запроса (см. filterMcpTools). Первый контур —
//    per-agent tools.deny в конфиге гейтвея, этот — второй для legacy.
//    Для выделенного shared brain список определяет только Gateway;
//  - tool_calls модели форвардятся gateway'у честно (finish_reason
//    "tool_calls"), иначе его agent-loop не смог бы продолжаться;
//  - max_tokens ограничен агентом, temperature 0, таймаут на вызов.
//
// Аутентификация — Bearer OPENCLAW_FACADE_TOKEN (секрет в runtime.env
// agent-service и в runtime.env OpenClaw). Пустой токен = endpoint выключен.
import { Router, type Request, type Response } from "express";
import { appendFileSync } from "node:fs";
import { config } from "../config.js";
import { db, audit, type AgentRow } from "../db.js";
import { chat, LlmError, type ChatMessage, type ChatResult } from "../llm/litellm.js";
import { POLICY_PROMPT } from "../persona/safety.js";
import { redactSecrets } from "../notify/max.js";
import { SCENE_TOOL, SCENE_TOOL_NAME } from "../vision/cameras.js";
import { runScene, runSceneDirect } from "../vision/runtime.js";
import { ASK_ROOM, SCENE_UNAVAILABLE, type SceneResult } from "../vision/scene.js";
import { noteSceneClarify, recordLastScene, sceneLease, stripSceneGrants } from "../vision/voice-lease.js";
import { voiceReceipt, VOICE_RECEIPT_HEADER } from "../vision/voice-receipt.js";

export const FACADE_ALIAS_PREFIX = "station/";
export const facadeRouter = createFacadeRouter(runScene, runSceneDirect);

function authFail(req: Request, res: Response): boolean {
  if (!config.openClawFacadeToken) {
    res.status(503).json({ error: { message: "facade disabled", type: "server_error" } });
    return true;
  }
  const m = /^Bearer\s+(.+)$/.exec(String(req.headers.authorization ?? ""));
  if (!m || m[1] !== config.openClawFacadeToken) {
    res.status(401).json({ error: { message: "bad facade token", type: "authentication_error" } });
    return true;
  }
  return false;
}

/** Alias активен, только если к агенту привязана станция с brain='openclaw'. */
function aliasActive(agentId: number): boolean {
  return !!db
    .prepare("SELECT 1 AS x FROM stations WHERE agent_id = ? AND brain = 'openclaw' LIMIT 1")
    .get(agentId);
}

function bad(res: Response, status: number, message: string, type = "invalid_request_error"): void {
  res.status(status).json({ error: { message, type } });
}

function systemHasPolicy(messages: ChatMessage[]): boolean {
  return messages.some(
    (m) => m.role === "system" && typeof m.content === "string" && m.content.includes(POLICY_PROMPT),
  );
}

/**
 * Lane хода из маркера [station-lane: <lane>], который brain вкладывает в
 * system-промпт. Гейтвей вживляет наш system в свой промпт, поэтому маркер
 * доезжает до facade нетронутым. Нет маркера → null (fail-closed для MCP).
 */
export function parseStationLane(messages: ChatMessage[] | null | undefined): string | null {
  for (const m of messages ?? []) {
    if (m?.role !== "system" || typeof m.content !== "string") continue;
    const hit = /\[station-lane:\s*([a-z_]+)\]/.exec(m.content);
    if (hit) return hit[1];
  }
  return null;
}

/**
 * Разрешённые MCP-серверы хода из маркера [station-mcp: a,b], который brain
 * берёт из снимка настроек станции. Нет маркера → null: тогда список
 * читается из env (аварийный STATION_CONFIG_SOURCE=env и старые ходы).
 */
export function parseStationMcp(messages: ChatMessage[] | null | undefined): string[] | null {
  for (const m of messages ?? []) {
    if (m?.role !== "system" || typeof m.content !== "string") continue;
    const hit = /\[station-mcp:\s*([a-z0-9,_-]*)\]/.exec(m.content);
    if (hit) return hit[1] ? hit[1].split(",").filter(Boolean) : [];
  }
  return null;
}

/**
 * Имена MCP-инструментов: наш file-mode — mcp__<slug>__<tool>; родной
 * OpenClaw (bundle-mcp) — <server>__<tool>. Список серверов гейтвея —
 * env OPENCLAW_MCP_SERVERS (запятая); mcp__ режется всегда.
 */
function mcpToolPrefixes(allowed: string[] | null): string[] {
  const servers = allowed ?? config.openClawMcpServers;
  return ["mcp__", ...servers.map((s) => `${s}__`)];
}

/**
 * Fail-closed фильтр MCP-тулзов из tools-массива запроса. Вызывается ТОЛЬКО
 * когда lane != general (или маркера нет): в general MCP разрешён. Это второй
 * контур поверх per-agent tools.deny в конфиге гейтвея (агент main запрещает
 * bundle-mcp, general — нет): если гейтвей всё же прислал MCP-тулзы в
 * не-general-ходе, модель их не увидит.
 */
export function filterMcpTools(tools: unknown[], allowed: string[] | null = null): { tools: unknown[]; removed: string[] } {
  const prefixes = mcpToolPrefixes(allowed);
  const kept: unknown[] = [];
  const removed: string[] = [];
  for (const t of tools) {
    const name = String((t as any)?.function?.name ?? "");
    if (name && prefixes.some((p) => name.startsWith(p))) removed.push(name);
    else kept.push(t);
  }
  return { tools: kept, removed };
}

const SHARED_BRAIN_ALIAS = "station/home";

export function createFacadeRouter(sceneRunner: typeof runScene, directRunner: typeof runSceneDirect = null) {
const router = Router();
router.post("/v1/chat/completions", async (req: Request, res: Response) => {
  const t0 = Date.now();
  if (authFail(req, res)) return;

  const body = req.body ?? {};
  const model = typeof body.model === "string" ? body.model : "";
  const messages = Array.isArray(body.messages) ? (body.messages as ChatMessage[]) : null;

  if (!messages || messages.length === 0 || messages.some((m) => !m || typeof m.role !== "string")) {
    bad(res, 400, "messages must be a non-empty array of {role, content}");
    return;
  }

  // Только alias 'station/<slug>'. Рекурсия ('agent:...' → runAgent) и любые
  // произвольные модели отклоняются: модель выбирает control plane.
  const slug = model.startsWith(FACADE_ALIAS_PREFIX) ? model.slice(FACADE_ALIAS_PREFIX.length) : null;
  if (!slug) {
    bad(res, 403, `facade accepts only ${FACADE_ALIAS_PREFIX}<agent> model aliases`, "forbidden");
    return;
  }
  if (!/^[a-z0-9][a-z0-9_-]{0,60}$/.test(slug)) {
    bad(res, 404, `unknown agent alias: ${model.slice(0, 80)}`, "not_found");
    return;
  }
  const agent = db.prepare("SELECT * FROM agents WHERE slug = ?").get(slug) as AgentRow | undefined;
  if (!agent) {
    bad(res, 404, `unknown agent alias: ${model.slice(0, 80)}`, "not_found");
    return;
  }
  if (!aliasActive(agent.id)) {
    // Пилот выключен (brain=legacy у всех станций агента) — alias не обслуживается.
    bad(res, 403, `alias ${model.slice(0, 80)} is not active for any openclaw station`, "forbidden");
    return;
  }

  // Only the authenticated, dedicated brain deployment uses Gateway policy
  // alone. Do not select this mode using a session key or prompt marker.
  const sharedBrain = config.openClawSharedAgent === "brain" && model === SHARED_BRAIN_ALIAS;
  const nameOf = (t: any): string => String(t?.function?.name ?? "");
  const offered: unknown[] = Array.isArray(body.tools) ? body.tools.filter((t: unknown) => nameOf(t) !== SCENE_TOOL_NAME) : [];
  // Допуск проверяется до tools-гейта и расходуется при первом обращении:
  // прямой путь сцены не зависит от того, прислал ли Gateway инструменты.
  const lease = config.stationSceneEnabled && sharedBrain ? sceneLease(messages) : null;
  // Инструмент сцены предлагается только ходу без распознанного намерения
  // (запасной путь); ход с привязкой scene до текстовой модели не доходит.
  const sceneToolOffered = !!(lease && !lease.scene && sceneRunner && config.openClawTools && offered.length &&
    (body.tool_choice == null || body.tool_choice === "auto"));
  let tools = offered;
  if (sceneToolOffered) tools = [...tools, SCENE_TOOL];
  if (!sharedBrain) {
    const lane = parseStationLane(messages);
    if (lane !== "general") {
      const f = filterMcpTools(offered, parseStationMcp(messages));
      tools = f.tools;
      if (f.removed.length) audit("facade.mcp_gate", { lane: lane ?? "unknown", removed: f.removed.slice(0, 12) });
    }
  }
  const forwardedTools = tools.length ? tools : undefined;
  const forwardedToolChoice = typeof body.tool_choice === "string" ? body.tool_choice : undefined;
  const names = tools.map(nameOf);
  if (forwardedTools) audit("facade.tools", { count: tools.length, names: names.slice(0, 12).join(",") });

  // Policy: добавить первым system-сообщением, если она ещё не приехала
  // (persona несёт её заголовком; дубль не создаём).
  const cleanMessages = stripSceneGrants(messages);
  const outgoing: ChatMessage[] = systemHasPolicy(cleanMessages)
    ? cleanMessages
    : [{ role: "system", content: POLICY_PROMPT }, ...cleanMessages];

  // Диагностический дамп (env-гейт, по умолчанию выключен): полный промпт,
  // который Gateway отправил модели. Секретов в промпте нет (только текст),
  // ключи в дамп не попадают.
  if (config.openClawFacadeDump) {
    try {
      appendFileSync(
        config.openClawFacadeDump,
        JSON.stringify({
          ts: new Date().toISOString(),
          alias: model,
          stream: body.stream === true,
          toolNames: Array.isArray(body.tools)
            ? body.tools.map((t: any) => String(t?.function?.name ?? t?.type ?? "?"))
            : [],
          messages: outgoing.map((m: any) => ({ role: m.role, content: m.content })),
        }) + "\n",
      );
    } catch {
      /* диагностика не должна ломать запрос */
    }
  }

  // «Тихий reasoning»: думающие модели при temperature=0 тратят max_tokens на
  // рассуждения и отдают пустой content (тот же эффект, от которого legacy-раннер
  // защищён boosted-повтором). Здесь повтора нет — бюджет одного вызова жёстче,
  // поэтому стартуем сразу с boosted-лимита; финальная длина всё равно
  // ограничена voiceClean на стороне brain router.
  const maxTokens = Math.min(Math.max(agent.max_tokens * 2, 600), 2000);
  const deadline = Math.min(t0 + config.openClawFacadeCallMs, lease?.deadline ?? Infinity);
  const callMs = Math.max(0, deadline - Date.now());
  // Отмена при обрыве клиента (Gateway отменил agent run) — не жечь LLM.
  // Внимание: req(IncomingMessage)'close' срабатывает сразу после вычитки
  // тела, а не при разрыве — слушаем close РЕСПОНСА и только если ответ
  // ещё не завершён (клиент ушёл до ответа).
  const ac = new AbortController();
  const signal = lease ? AbortSignal.any([ac.signal, lease.signal]) : ac.signal;
  const onClose = () => { if (!res.writableEnded) ac.abort(); };
  res.on("close", onClose);
  const timer = setTimeout(() => ac.abort(), callMs);

  const meta: Record<string, unknown> = {
    alias: model,
    // Модель и признак fallback пишем всегда, не только при успехе:
    // падение primary без запасной модели иначе оставляет событие без модели.
    model: agent.model,
    fallback: false,
    ms: 0,
    ok: false,
    promptChars: outgoing.reduce((n: number, m: any) => n + (typeof m.content === "string" ? m.content.length : 0), 0),
    maxTokens,
    ...(sharedBrain ? {
      offeredTools: offered.length,
      forwardedTools: tools.length,
      toolSchemaBytes: Buffer.byteLength(JSON.stringify(tools)),
      dahuaTools: names.filter((n) => n.startsWith("dahua__")).length,
      mikrotikTools: names.filter((n) => n.startsWith("mikrotik__")).length,
      dismissTaskOffered: names.includes("dismiss_task"),
      snapshotImageOffered: names.includes("dahua__snapshot_image"),
    } : {}),
    ...(config.openClawFacadeReasoningEffort ? { effort: config.openClawFacadeReasoningEffort } : {}),
  };
  const callModel = (m: string) =>
    chat({
      model: m,
      messages: outgoing,
      temperature: 0,
      max_tokens: maxTokens,
      tools: forwardedTools,
      tool_choice: forwardedToolChoice,
      signal,
      noRoutingFallback: !!lease,
      reasoning_effort: config.openClawFacadeReasoningEffort || undefined,
    });
  try {
    let usedModel = agent.model;
    let fallbackUsed = false;
    let result: ChatResult;
    if (lease?.scene) {
      // Прямой путь: намерение распознано на входе в голосовой ход, текстовая
      // модель не вызывается вовсе — отравленная история не может подменить
      // свежий кадр. Голос слышит только фразу/описание из scene.
      meta.scene = "direct";
      const binding = lease.scene.selector
        ? { question: lease.scene.question, selector: lease.scene.selector }
        : { question: lease.scene.question };
      let sceneResult: SceneResult;
      try {
        sceneResult = directRunner ? await directRunner(binding, deadline, signal) : SCENE_UNAVAILABLE;
      } catch {
        sceneResult = SCENE_UNAVAILABLE;
      }
      if (typeof sceneResult === "string") {
        // «В какой комнате посмотреть?» запоминает вопрос: ответ комнатой
        // следующим ходом запустит захват с ним. Остальные строки — честные
        // отказы без кадра и без квитанции.
        if (sceneResult === ASK_ROOM) noteSceneClarify(lease.scene.device, lease.scene.question);
        result = { content: sceneResult, toolCalls: [], usage: null, model: "scene/direct" };
      } else {
        // Квитанция — только с кадром (включая UNCLEAR: снимок честный,
        // вложение остаётся). Привязка к последней сцене — тоже только с кадром.
        const receipt = voiceReceipt(lease.id, lease.deadline, sceneResult.frame, sceneResult.description);
        if (receipt) res.setHeader(VOICE_RECEIPT_HEADER, receipt);
        recordLastScene(lease.scene.device, lease.scene.selector, lease.scene.question);
        result = { content: sceneResult.description, toolCalls: [], usage: null, model: "scene/direct" };
      }
      usedModel = "scene/direct";
    } else {
      try {
        result = await callModel(agent.model);
      } catch (e) {
        if (!lease && e instanceof LlmError && agent.fallback_model && !signal.aborted) {
          fallbackUsed = true;
          usedModel = agent.fallback_model;
          result = await callModel(agent.fallback_model);
        } else {
          throw e;
        }
      }
      if (result.toolCalls.some(t => t.name === SCENE_TOOL_NAME)) {
        const call = result.toolCalls[0];
        const content = sceneToolOffered && !result.invalidToolEnvelope && result.toolCalls.length === 1 && call.id && call.name === SCENE_TOOL_NAME
          ? await sceneRunner(call.arguments, deadline, signal) : SCENE_UNAVAILABLE;
        if (typeof content !== "string" && lease && !signal.aborted && Date.now() < deadline) {
          const receipt = voiceReceipt(lease.id, lease.deadline, content.frame, content.description);
          if (receipt) res.setHeader(VOICE_RECEIPT_HEADER, receipt);
        }
        result = { ...result, content: typeof content === "string" ? content : content.description, toolCalls: [] };
      }
    }
    if (res.destroyed) return;
    meta.ok = true;
    meta.model = usedModel;
    meta.fallback = fallbackUsed;
    meta.outChars = result.content.length;
    if (Number.isSafeInteger(result.usage?.prompt_tokens)) meta.promptTokens = result.usage.prompt_tokens;
    if (result.toolCalls?.length) meta.toolCalls = result.toolCalls.length;
    // tool_calls модели форвардим gateway'у (finish_reason "tool_calls"):
    // это продолжение его agent-loop (диспетчеризация клиентских инструментов
    // реестра). Схемы этих вызовов приходили тем же tools-массивом.
    const toolCalls = (result.toolCalls ?? []).map((t) => ({
      id: t.id,
      type: "function" as const,
      function: { name: t.name, arguments: t.arguments },
    }));
    const finishReason = toolCalls.length ? "tool_calls" : "stop";
    // OpenClaw может звать провайдера со stream:true — отдаём валидный SSE
    // (один delta из финального текста/tool_calls + [DONE]); внутри всё равно
    // один non-streaming вызов LiteLLM, инкрементальных дельт не будет.
    if (body.stream === true) {
      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache");
      const id = `facade-${Date.now().toString(36)}`;
      const created = Math.floor(Date.now() / 1000);
      const usage = result.usage ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
      const firstDelta = toolCalls.length
        ? { role: "assistant", tool_calls: toolCalls.map((tc, i) => ({ index: i, ...tc })) }
        : { role: "assistant", content: result.content };
      const chunk = `data: ${JSON.stringify({
        id,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [{ index: 0, delta: firstDelta, finish_reason: null }],
      })}\n\ndata: ${JSON.stringify({
        id,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
        usage,
      })}\n\ndata: [DONE]\n\n`;
      res.write(chunk);
      res.end();
      return;
    }
    res.json({
      id: `facade-${Date.now().toString(36)}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model, // alias, как прислал OpenClaw
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: result.content, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) },
          finish_reason: finishReason,
        },
      ],
      usage: result.usage ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    });
  } catch (e) {
    const status = e instanceof LlmError ? e.status : 500;
    meta.error = redactSecrets(String(e)).slice(0, 200);
    bad(res, status >= 400 && status < 600 ? status : 500, "facade upstream error", "api_error");
  } finally {
    clearTimeout(timer);
    res.off("close", onClose);
    meta.ms = Date.now() - t0;
    // Содержимое сообщений в audit не пишем: только мета.
    audit("facade.model", meta, null, agent.id);
  }
});
return router;
}
