// BrainRouter: исполнение turn через OpenClaw Gateway для станций с
// brain='openclaw'. agent-service остаётся control plane — история,
// дедлайн, реестр и исполнение инструментов, voiceClean и финальный текст
// считаются здесь; OpenClaw возвращает текст и tool-интенты. Персона сюда
// больше не вставляется: личность агента живёт в workspace-файлах гейтвея
// (SOUL.md/AGENTS.md, правятся через agents.files.* / Control UI).
//
// Половина 2 (openclaw-control-plane.md §2–§3): проекция реестра через
// клиентский tool-контракт HTTP-endpoint (request `tools` + follow-up
// `role:tool`); исполнение — только здесь, через Alfred/Home-фасад.
// Правила мутаций: ровно одна запись за ход (счётчик в этом модуле),
// operation_id создаёт сервер до исполнителя, dry_run блокирует запись
// честным текстом, после начала записи legacy-fallback запрещён
// (BrainTurn.mutated), при нехватке времени — последний достоверный
// tool result, а не новая попытка записи.
//
// Fallback-контракт (§3.9): до начала любой записи сбой OpenClaw честно
// уводит turn в прежний legacy runner (см. routes/data.ts).
import { config } from "../config.js";
import { audit, type AgentRow, type StationRow } from "../db.js";
import { getStationConfig, type StationConfigSnapshot } from "../station-config.js";
import type { ChatMessage } from "../llm/litellm.js";
import { voiceClean } from "./voice.js";
import { resolveVoiceWindow, type VoiceWindow } from "../voice/budget.js";
import { openClawChat, type OpenClawToolCall } from "../openclaw/client.js";
import { sharedVoiceChat } from "../openclaw/shared-chat.js";
import {
  registrySnapshot,
  projectClientTools,
  executeToolCall,
  type RegistrySnapshot,
  type ToolCallResult,
} from "../tools/registry.js";

export interface BrainToolEvent {
  name: string;
  outcome?: string;
  ms: number;
}

export interface BrainTurn {
  ok: boolean;
  /** Техническая причина сбоя (в audit; не озвучивается). */
  reason?: string;
  deadline?: boolean;
  content?: string;
  msTotal: number;
  finish: "answer" | "error";
  brain: "openclaw";
  /** Начата ли мутация (после неё legacy-fallback запрещён, §3.9). */
  mutated?: boolean;
  /** Выполненные вызовы инструментов (audit/agent_meta). */
  tools?: BrainToolEvent[];
  rounds?: number;
}

/** Компактная подсказка реестра в system: модели не нужен лишний tool_search-раунд.
 * Без MCP-инструментов текст неизменен (существующие тесты/промпты); с MCP —
 * общая метка, т.к. реестр больше не только про умный дом. */
function toolsHint(snap: RegistrySnapshot): string {
  const parts = snap.tools.map((t) => {
    if (t.name === "light.set") {
      const names = ((t.input_schema.properties as any)?.light?.enum ?? []) as string[];
      return `light.set(light: ${names.slice(0, 8).join("|")}, on: true|false) — включить/выключить свет`;
    }
    if (t.name === "home.status") {
      return `home.status() — текущее состояние света`;
    }
    if (t.name === "home.query") {
      return (
        `home.query(what: areas|devices|state, area?, name?, domain?) — комнаты, устройства и их состояния из Home Assistant; ` +
        `конфигурацию дома бери только из этого инструмента, не угадывай названия и значения; ` +
        `для state всегда указывай name (что именно: «температура», «влажность») — после результата новых вызовов не будет; ` +
        `в ответе ambiguous: true — спроси пользователя, что именно он имеет в виду, сам не выбирай; ` +
        `это только чтение, свет — через light.set`
      );
    }
    // MCP и прочие внешние инструменты: имя, параметры, короткое описание
    const props = Object.keys(((t.input_schema as any)?.properties ?? {}) as Record<string, unknown>);
    const args = props.slice(0, 5).join(", ");
    const description = t.description.replace(/\s+/g, " ").slice(0, 120);
    return `${t.name}(${args}) — ${description}`;
  });
  const label = snap.tools.some((t) => t.executor === "mcp")
    ? "Инструменты (вызывай для действий и вопросов о состоянии; не отвечай о выполнении без инструмента)"
    : "Инструменты умного дома (вызывай для действий и вопросов о состоянии, не отвечай о доме без них)";
  return `\n${label}: ${parts.join("; ")}.`;
}

/** Follow-up после tool_calls: assistant(tool_calls) + role:tool результаты. */
function followUpMessages(
  base: ChatMessage[],
  assistantContent: string,
  toolCalls: OpenClawToolCall[],
  results: { call: OpenClawToolCall; res: ToolCallResult }[],
): ChatMessage[] {
  return [
    ...base,
    {
      role: "assistant",
      content: assistantContent || "",
      tool_calls: toolCalls.map((c) => ({
        id: c.id,
        type: "function",
        function: { name: c.name, arguments: c.arguments },
      })),
    },
    ...results.map((r) => ({
      role: "tool",
      tool_call_id: r.call.id,
      name: r.call.name,
      content: r.res.text,
    })),
  ];
}

export async function runOpenClawTurn(opts: {
  agent: AgentRow;
  station: StationRow;
  messages: ChatMessage[];
  /** dry_run станции блокирует запись до исполнителя. */
  mutations?: "allow" | "block";
  /** Начало хода (Date.now() в роуте): бюджет считается от него, а не от
   *  запуска мозга — Альфред, мозг и фолбэк делят один дедлайн хода. */
  turnStartedAt?: number;
  voiceWindow?: VoiceWindow;
  signal?: AbortSignal;
  /** Lane хода (ЭТАП 2 lanes-mcp): MCP-инструменты проецируются ТОЛЬКО
   *  для general. home/yandex_service/clarify и undefined (классификатор
   *  выключен — lane неизвестен) MCP не видят (fail-closed). */
  lane?: string;
  /** Неизменяемый снимок настроек хода: список разрешённых MCP-серверов. */
  configSnap?: StationConfigSnapshot;
}): Promise<BrainTurn> {
  const t0 = Date.now();
  const { agent, station } = opts;
  const mutations = opts.mutations ?? "allow";
  const window = opts.voiceWindow ?? resolveVoiceWindow(station.id, opts.turnStartedAt ?? t0);
  const remaining = () => window.gatewayDeadlineAt - Date.now();
  const stopped = (reason: string, deadline: boolean, extra?: Pick<BrainTurn, 'mutated' | 'tools' | 'rounds'>): BrainTurn => ({
    ok: false, reason, deadline, msTotal: Date.now() - t0, finish: 'error', brain: 'openclaw', ...extra,
  });
  const expired = () => remaining() <= 0 || opts.signal?.aborted;
  if (expired()) return stopped(opts.signal?.aborted ? 'voice request canceled' : 'openclaw deadline expired before admission', !opts.signal?.aborted);
  if (!config.openClawEnabled || !config.openClawToken || !config.openClawBaseUrl) {
    return { ok: false, reason: "openclaw disabled", msTotal: 0, finish: "error", brain: "openclaw" };
  }
  if (config.openClawSharedAgent) {
    // dry_run нельзя переправлять в runtime с независимой tool policy.
    const user = opts.messages.filter((m) => m.role === "user").at(-1)?.content;
    const reply = mutations === "block" || typeof user !== "string"
      ? { ok: false as const, error: "shared chat incompatible with this turn", ms: 0 }
      : await sharedVoiceChat(station.device, user, remaining, opts.signal);
    if (expired() || (!reply.ok && /deadline expired/.test(reply.error))) {
      return stopped(reply.ok ? 'shared chat deadline expired' : reply.error, !opts.signal?.aborted);
    }
    const content = reply.ok && reply.finishReason !== "tool_calls" ? voiceClean(reply.content, 600) : undefined;
    audit("brain.openclaw.shared", { ok: !!content, ms: Date.now() - t0 }, station.id, agent.id);
    return content
      ? { ok: true, content, rounds: 1, msTotal: Date.now() - t0, finish: "answer", brain: "openclaw" }
      : { ok: false, reason: reply.ok ? "no final voice answer" : reply.error, msTotal: Date.now() - t0, finish: "error", brain: "openclaw" };
  }
  // Персона здесь не вставляется: личность и правила агента живут в
  // workspace-файлах гейтвея (SOUL.md/AGENTS.md агентов main/general,
  // правятся через agents.files.* / Control UI; откат и исходник —
  // .opencode/handoffs/persona-station.md). Отсюда уезжает только
  // служебная часть: lane-маркер, подсказка реестра и контекст моста.
  // Policy-заголовок модель-запросу добавляет facade (persona/safety.ts
  // → model-facade.ts) — этот путь изменением не затрагивается.
  // Маркер lane для model-facade (fail-closed фильтр MCP-тулзов запроса):
  // гейтвей вживляет наш system в свой промпт, маркер доезжает до facade.
  const mcp = (opts.configSnap ?? getStationConfig(station)).mcpServers.join(",");
  let system = `[station-lane: ${opts.lane ?? "unknown"}] [station-mcp: ${mcp}]`;
  // MCP — только для lane general (§1.5): прочие lane и выключенный
  // классификатор (lane неизвестен) их не видят.
  // home.query — только чтение из HA, поэтому его видят домашние lane
  // (home, general) и lane неизвестный (классификатор выключен для станции);
  // yandex_service/clarify его не получают.
  const homeLane = opts.lane === undefined || opts.lane === "home" || opts.lane === "general";
  const snap = config.openClawTools
    ? registrySnapshot(agent, { mcp: opts.lane === "general", home: homeLane })
    : { version: "off", tools: [] };
  if (snap.tools.length > 0) system += toolsHint(snap);
  // Контекст моста (system от quasar-bridge) — как в legacy runner: в конец
  // служебной части, не вместо неё.
  const incomingSystem = opts.messages.find((m) => m.role === "system");
  if (incomingSystem?.content && incomingSystem.content.trim()) {
    system += `\n\n[контекст моста]\n${incomingSystem.content}`;
  }
  // Краткая память: та же история моста, тем же окном, что и legacy.
  const hist = opts.messages.filter((m) => m.role !== "system").slice(-(agent.memory_turns * 2 + 1));
  const baseMessages: ChatMessage[] = [{ role: "system", content: system }, ...hist];

  const tools = projectClientTools(snap);
  // Lane general — отдельный агент гейтвея с родным MCP (см. docs/openclaw-mcp.md):
  // main в его конфиге запрещает bundle-mcp, general — нет. Пустой
  // OPENCLAW_AGENT_TARGET_GENERAL = все ходы на обычном таргете (fail-closed).
  const agentTarget =
    opts.lane === "general" && config.openClawAgentTargetGeneral
      ? config.openClawAgentTargetGeneral
      : config.openClawAgentTarget;

  const toolEvents: BrainToolEvent[] = [];
  let mutated = false;
  let mutationsDone = 0;
  let rounds = 0;

  const call = (messages: ChatMessage[]) => openClawChat({ messages, timeoutMs: remaining(), signal: opts.signal, tools, agentTarget });
  const stopRound = (reason?: string) => stopped(reason ?? (opts.signal?.aborted ? 'voice request canceled' : 'openclaw deadline expired'), !opts.signal?.aborted, { mutated, tools: toolEvents, rounds });
  let reply = await call(baseMessages);
  rounds++;
  if (expired() || (!reply.ok && reply.error === 'openclaw deadline expired')) return stopRound(reply.ok ? undefined : reply.error);

  if (reply.ok && reply.finishReason === "tool_calls" && reply.toolCalls.length > 0) {
    // Раунд инструментов: исполняем последовательно, ровно одну мутацию за
    // ход; вторую запись блокируем честным rejected (§3.4).
    const results: { call: OpenClawToolCall; res: ToolCallResult }[] = [];
    for (const call of reply.toolCalls) {
      if (expired()) return stopRound();
      // Каждый tool_call_id обязан получить role:tool-ответ (иначе follow-up
      // невалиден для gateway/модели); сверх шести вызовов — честный rejected.
      if (results.length >= 6) {
        const res: ToolCallResult = {
          ok: false,
          text: JSON.stringify({ ok: false, outcome: "rejected", reason: "too many calls" }),
          ms: 0,
          outcome: "rejected",
          voice: "Слишком много действий за раз",
        };
        results.push({ call, res });
        toolEvents.push({ name: call.name, outcome: "rejected:cap", ms: 0 });
        continue;
      }
      if (snap.tools.every((t) => t.name !== call.name)) {
        results.push({ call, res: { ok: false, text: JSON.stringify({ ok: false, outcome: "rejected", reason: "unknown tool" }), ms: 0, outcome: "rejected" } });
        toolEvents.push({ name: call.name, outcome: "rejected", ms: 0 });
        continue;
      }
      const isWrite = snap.tools.find((t) => t.name === call.name)?.side_effect === "write";
      if (isWrite && mutationsDone >= 1) {
        const res: ToolCallResult = {
          ok: false,
          text: JSON.stringify({ ok: false, outcome: "rejected", reason: "one mutation per turn" }),
          ms: 0,
          outcome: "rejected",
          voice: "В этот раз только одно действие",
        };
        results.push({ call, res });
        toolEvents.push({ name: call.name, outcome: "rejected:one-per-turn", ms: 0 });
        continue;
      }
      let args: unknown;
      try {
        args = call.arguments ? JSON.parse(call.arguments) : {};
      } catch {
        args = undefined;
      }
      const res = await executeToolCall(snap, call.name, args, {
        station,
        agent,
        mutations,
        remainingMs: () => Math.max(1, remaining()),
        turnId: `${station.id}-${t0}`,
      });
      if (res.mutated) {
        mutated = true;
        mutationsDone++;
      }
      results.push({ call, res });
      toolEvents.push({ name: call.name, outcome: res.outcome, ms: res.ms });
    }
    // Не хватает времени на второй model-раунд — отвечаем последним
    // достоверным tool result (§5), новой записи не начинаем.
    const lastVoice = [...results].reverse().find((r) => r.res.voice)?.res.voice;
    const followWindow = remaining();
    if (expired()) return stopRound();
    if (followWindow < 2200) {
      const direct = voiceClean(lastVoice ?? "Команда выполнена не до конца", 600);
      audit(
        "brain.openclaw",
        { ok: true, ms: Date.now() - t0, rounds, chars: direct?.length ?? 0, tools: toolEvents, mutated, note: "direct tool answer" },
        station.id,
        agent.id,
      );
      if (!direct) {
        return { ok: false, reason: "empty after voiceClean", msTotal: Date.now() - t0, finish: "error", brain: "openclaw", mutated, tools: toolEvents, rounds };
      }
      return { ok: true, content: direct, msTotal: Date.now() - t0, finish: "answer", brain: "openclaw", mutated, tools: toolEvents, rounds };
    }
    // Follow-up: agent run с tool-результатами; новые tool_calls не
    // исполняем (лимит раундов) — модель должна ответить текстом.
    const followUp = followUpMessages(baseMessages, reply.content, reply.toolCalls, results);
    const second = await call(followUp);
    rounds++;
    if (expired() || (!second.ok && second.error === 'openclaw deadline expired')) return stopRound(second.ok ? undefined : second.error);
    if (second.ok && second.finishReason === "tool_calls") {
      // Повторные tool_calls не исполняются: честный ответ по последнему
      // tool result, повторной записи нет.
      const direct = voiceClean(lastVoice ?? "Команда отправлена, подтверждения нет", 600);
      audit(
        "brain.openclaw",
        { ok: true, ms: Date.now() - t0, rounds, chars: direct?.length ?? 0, tools: toolEvents, mutated, note: "tool_calls on final round" },
        station.id,
        agent.id,
      );
      if (!direct) {
        return { ok: false, reason: "empty after voiceClean", msTotal: Date.now() - t0, finish: "error", brain: "openclaw", mutated, tools: toolEvents, rounds };
      }
      return { ok: true, content: direct, msTotal: Date.now() - t0, finish: "answer", brain: "openclaw", mutated, tools: toolEvents, rounds };
    }
    if (!second.ok) {
      // Сбой после инструментов: до записи — обычный fallback; после записи
      // legacy-запрещён (§3.9) — честный ответ по фактическому tool result.
      audit("brain.openclaw", { ok: false, ms: Date.now() - t0, error: second.error?.slice(0, 300), rounds, tools: toolEvents, mutated }, station.id, agent.id);
      if (mutated) {
        const honest = voiceClean(lastVoice ?? "Команда отправлена, результат неизвестен", 600) ?? "Команда отправлена, результат неизвестен";
        return { ok: false, reason: second.error, content: honest, msTotal: Date.now() - t0, finish: "error", brain: "openclaw", mutated: true, tools: toolEvents, rounds };
      }
      return { ok: false, reason: second.error, msTotal: Date.now() - t0, finish: "error", brain: "openclaw", mutated, tools: toolEvents, rounds };
    }
    reply = second;
  }

  audit(
    "brain.openclaw",
    {
      ok: reply.ok,
      ms: reply.ms,
      error: reply.ok ? undefined : reply.error?.slice(0, 300),
      chars: reply.ok ? reply.content.length : undefined,
      ...(tools.length ? { tools: toolEvents, mutated, registry: snap.version } : {}),
      rounds,
    },
    station.id,
    agent.id,
  );

  if (!reply.ok) {
    return { ok: false, reason: reply.error, msTotal: Date.now() - t0, finish: "error", brain: "openclaw", mutated, tools: toolEvents, rounds };
  }
  // Голосовая нормализация — только финальная, наша (markdown/шум/длина).
  // Рабочий предел ~600 символов; жёсткий потолок 1024 остаётся для пути
  // Диалогов и здесь соблюдается автоматически (600 < 1024).
  const cleaned = voiceClean(reply.content, 600);
  if (!cleaned) {
    return { ok: false, reason: "empty after voiceClean", msTotal: Date.now() - t0, finish: "error", brain: "openclaw", mutated, tools: toolEvents, rounds };
  }
  return { ok: true, content: cleaned, msTotal: Date.now() - t0, finish: "answer", brain: "openclaw", mutated, tools: toolEvents, rounds };
}
