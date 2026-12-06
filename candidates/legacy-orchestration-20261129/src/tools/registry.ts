// ToolRegistry — Половина 2 OpenClaw-пилота (.opencode/handoffs/openclaw-
// control-plane.md §2). agent-service остаётся control plane: descriptors,
// валидация аргументов, operation_id, «одна мутация за ход», исполнение и
// audit живут здесь. OpenClaw видит только имена и схемы — через клиентский
// tool-контракт HTTP-endpoint (request `tools` + follow-up `role:tool`);
// нативных инструментов и ключей у gateway нет.
//
// Права: каталог агента выбирает agents.tools_enabled — поимённо или `*`
// (оба класса, read+write). Отдельных device grants и allowlist на уровне
// реестра нет: цель ограничена физической применимостью — резолв по
// подтверждённым владельцем привязкам Alfred (bindings); liveness и честный
// исход возвращает исполнитель.
//
// Исполнение — только Alfred/Home-фасад (alfred/live.ts executor): single-
// flight, no-op по свежему состоянию, readback, недублирование POST,
// unconfirmed-блок и audit уже в нём. operation_id создаётся ЗДЕСЬ до
// вызова исполнителя; для HA-пути он же идёт в durable HomeOperations.
import { createHash } from "node:crypto";
import { audit, agentToolsEnabled, type AgentRow, type StationRow } from "../db.js";
import { operationId } from "../home/ops.js";
import { loadConfirmedBindings } from "../alfred/catalog.js";
import { getLiveExecutor } from "../alfred/live.js";
import { config } from "../config.js";
import { ownerMcpSnapshot, executeOwnerMcpTool, type OwnerMcpToolDescriptor } from "../mcp/owner-registry.js";
import { HOME_QUERY_DOMAINS, getHomeQuery, homeQueryAvailable, parseHomeQueryArgs } from "../home/query.js";

export type ToolSideEffect = "read" | "write";
export type ToolOutcome = "executed" | "no_op" | "unconfirmed" | "unavailable" | "rejected"
  // home.query (read): найдено / пусто / неоднозначно — честные исходы чтения.
  | "ok" | "empty" | "ambiguous";

export interface ToolDescriptor {
  name: string;
  version: string;
  description: string;
  capabilities: string;
  input_schema: Record<string, unknown>;
  side_effect: ToolSideEffect;
  target_kind: "none" | "station" | "home" | "external";
  reversibility: "reversible" | "irreversible";
  confirmation: "none" | "user";
  readback: "none" | "required";
  timeout_ms: number;
  executor: "builtin" | "home_facade" | "mcp";
}

/** Канонический свет реестра: подтверждённые привязки, без обращений к облаку. */
export interface RegistryLight {
  /** Каноническое имя (комната привязки) — идёт в enum схемы. */
  name: string;
  deviceId: string;
  aliases: string[];
}

/** Резолв источника света: bindings (room/phrase), без учёта регистра. */
export function registryLights(bindingsFile = config.alfredConfirmedBindingsFile): RegistryLight[] {
  let rules;
  try {
    rules = loadConfirmedBindings(bindingsFile);
  } catch (e) {
    audit("tools.bindings_error", { error: String(e).slice(0, 200) });
    return [];
  }
  const byId = new Map<string, RegistryLight>();
  for (const r of rules) {
    const norm = (s: string) => s.trim().toLowerCase();
    const existing = byId.get(r.deviceId);
    if (r.room) {
      // Комнатная привязка задаёт каноническое имя; фразовые — алиасы.
      if (existing) existing.aliases.push(norm(r.room));
      else byId.set(r.deviceId, { name: norm(r.room), deviceId: r.deviceId, aliases: [norm(r.room)] });
      continue;
    }
    if (r.phrase) {
      const phrase = norm(r.phrase);
      if (existing) existing.aliases.push(phrase);
      else byId.set(r.deviceId, { name: phrase, deviceId: r.deviceId, aliases: [phrase] });
    }
  }
  const lights = [...byId.values()];
  for (const l of lights) l.aliases = [...new Set(l.aliases)];
  return lights;
}

function lightSetDescriptor(lights: RegistryLight[]): ToolDescriptor {
  const names = [...new Set(lights.flatMap((l) => [l.name, ...l.aliases]))];
  return {
    name: "light.set",
    version: "1",
    description: `Включить или выключить свет. Доступный свет: ${names.join(", ")}.`,
    capabilities: "on/off для источников света",
    input_schema: {
      type: "object",
      properties: {
        light: { type: "string", enum: names, description: "какой свет (комната или название)" },
        on: { type: "boolean", description: "true — включить, false — выключить" },
      },
      required: ["light", "on"],
      additionalProperties: false,
    },
    side_effect: "write",
    target_kind: "home",
    reversibility: "reversible",
    confirmation: "none",
    readback: "required",
    timeout_ms: 9000,
    executor: "home_facade",
  };
}

function homeStatusDescriptor(lights: RegistryLight[]): ToolDescriptor {
  const names = [...new Set(lights.map((l) => l.name))];
  return {
    name: "home.status",
    version: "1",
    description: "Текущее состояние света (вкл/выкл/неизвестно). Используй для вопросов о состоянии.",
    capabilities: "чтение состояния источников света",
    input_schema: {
      type: "object",
      properties: {
        light: { type: "string", enum: names, description: "не задано — весь свет" },
      },
      additionalProperties: false,
    },
    side_effect: "read",
    target_kind: "home",
    reversibility: "reversible",
    confirmation: "none",
    readback: "none",
    timeout_ms: 4000,
    executor: "home_facade",
  };
}

/** Чтение дома из Home Assistant (home/query.ts): без локального списка устройств. */
function homeQueryDescriptor(): ToolDescriptor {
  return {
    name: "home.query",
    version: "1",
    description:
      "Чтение умного дома из Home Assistant в реальном времени: комнаты, устройства и их состояния. " +
      "Отвечай о доме (что есть в комнате, температура, влажность, включено ли) только по результату этого инструмента — " +
      "названия и значения не угадывай. " +
      "Повторный вызов после получения результата не исполняется — запрашивай сразу точно. " +
      "Если в результате ambiguous: true — спроси пользователя, что именно он имеет в виду (назови 2–3 варианта из candidates), а не выбирай сам. " +
      "Ничего не включает и не выключает: для света есть light.set.",
    capabilities: "чтение комнат, устройств и состояний умного дома",
    input_schema: {
      type: "object",
      properties: {
        what: {
          type: "string",
          enum: ["areas", "devices", "state"],
          description:
            "areas — список комнат; devices — что есть в комнате: устройства и их сущности (можно сузить area/name/domain); " +
            "state — текущие состояния: обязательно сузь через name (что именно) и/или area, domain",
        },
        area: { type: "string", description: "комната по имени, например «Спальня»" },
        name: {
          type: "string",
          description:
            "что именно интересует, одно-два слова: «температура», «влажность», «давление», «мох». " +
            "Для state указывай всегда: без name совпадений будет слишком много",
        },
        domain: { type: "string", enum: [...HOME_QUERY_DOMAINS], description: "домен сущности" },
      },
      required: ["what"],
      additionalProperties: false,
    },
    side_effect: "read",
    target_kind: "home",
    reversibility: "reversible",
    confirmation: "none",
    readback: "none",
    timeout_ms: 4000,
    executor: "builtin",
  };
}

export interface RegistrySnapshot {
  version: string;
  tools: ToolDescriptor[];
}

/**
 * Снимок реестра агента: `*` или поимённо из agents.tools_enabled.
 * MCP (ЭТАП 2 lanes-mcp): при opts.mcp (lane general) к билтинам
 * добавляются инструменты file-mode серверов (MCP_ENABLED/MCP_SERVERS_FILE),
 * отфильтрованные тем же каталогом агента; имена — канонические
 * mcp__<slug>__<tool>. Без MCP или без инструментов — результат идентичен
 * прежнему поведению.
 *
 * home.query (read, из Home Assistant): при opts.home (lane хода разрешает)
 * и настроенном HA (HOME_HA_URL + HOME_HA_TOKEN_FILE) — по каталогу агента
 * (`*` или поимённо). От света не зависит, поэтому проектируется и в ветке
 * без привязок; без opt-in результат прежний.
 */
export function registrySnapshot(agent: AgentRow, opts: { mcp?: boolean; home?: boolean } = {}): RegistrySnapshot {
  const enabled = agentToolsEnabled(agent);
  if (enabled.length === 0) return { version: "empty", tools: [] };
  const all = enabled.includes("*");
  const lights = registryLights();
  const mcpIncluded =
    opts.mcp && config.mcpEnabled && config.mcpServersFile
      ? ownerMcpSnapshot().tools.filter((t) => all || enabled.includes(t.name))
      : [];
  const homeIncluded =
    opts.home && homeQueryAvailable() && (all || enabled.includes("home.query"))
      ? [homeQueryDescriptor()]
      : [];
  // Без известного света билтины не проектируются (модель не должна получить
  // схему, которую control plane не может исполнить); MCP и home.query —
  // независимы от привязок.
  if (lights.length === 0) {
    const tools: ToolDescriptor[] = [...homeIncluded, ...mcpIncluded];
    if (tools.length === 0) return { version: "no-lights", tools: [] };
    const version = createHash("sha256")
      .update(tools.map((t) => `${t.name}@${t.version}`).join("|") + "#0")
      .digest("hex")
      .slice(0, 10);
    return { version, tools };
  }
  const tools: ToolDescriptor[] = [];
  if (all || enabled.includes("light.set")) tools.push(lightSetDescriptor(lights));
  if (all || enabled.includes("home.status")) tools.push(homeStatusDescriptor(lights));
  tools.push(...homeIncluded);
  tools.push(...mcpIncluded);
  const version = createHash("sha256")
    .update(tools.map((t) => `${t.name}@${t.version}`).join("|") + `#${lights.length}`)
    .digest("hex")
    .slice(0, 10);
  return { version, tools };
}

/** Проекция в клиентский tool-контракт gateway (OpenAI function specs). */
export function projectClientTools(snap: RegistrySnapshot): unknown[] {
  return snap.tools.map((t) => ({
    type: "function",
    function: { name: t.name, description: t.description, parameters: t.input_schema },
  }));
}

export interface ToolCallCtx {
  station: StationRow;
  agent: AgentRow;
  /** dry_run станции: write честно блокируется до исполнителя. */
  mutations: "allow" | "block";
  /** Остаток до дедлайна turn, мс (без резерва финализации). */
  remainingMs: () => number;
  /** turn_id для сквозной корреляции в audit. */
  turnId: string;
}

export interface ToolCallResult {
  ok: boolean;
  /** Безопасный текст результата для модели (JSON-строка). */
  text: string;
  /** Голосовая форма для прямого ответа при нехватке времени. */
  voice?: string;
  outcome?: ToolOutcome;
  operationId?: string;
  ms: number;
  /** Начата ли мутация (запрет legacy-fallback после неё). */
  mutated?: boolean;
}

function result(
  ok: boolean,
  text: string,
  extra: Partial<ToolCallResult> = {},
): ToolCallResult {
  return { ok, text, ms: 0, ...extra };
}

/** Строгая валидация аргументов light.set по схеме дескриптора. */
function parseLightArgs(desc: ToolDescriptor, args: unknown): { light: string; on: boolean } | { error: string } {
  if (!args || typeof args !== "object" || Array.isArray(args)) return { error: "аргументы должны быть объектом" };
  const o = args as Record<string, unknown>;
  const enumNames = ((desc.input_schema.properties as any)?.light?.enum ?? []) as string[];
  if (typeof o.light !== "string") return { error: "light обязателен (строка)" };
  const light = o.light.trim().toLowerCase();
  if (!enumNames.includes(light)) return { error: `неизвестный свет «${String(o.light).slice(0, 40)}»` };
  if (typeof o.on !== "boolean") return { error: "on обязателен (boolean)" };
  const unknown = Object.keys(o).filter((k) => k !== "light" && k !== "on");
  if (unknown.length) return { error: `лишние поля: ${unknown.join(",")}` };
  return { light, on: o.on };
}

/** Тестовый хук: подменить live-исполнитель (null — прод-синглтон). */
let executorForTests: ReturnType<typeof getLiveExecutor> | null = null;
function executor() {
  return executorForTests ?? getLiveExecutor();
}
export function _setToolRegistryExecutorForTests(e: ReturnType<typeof getLiveExecutor> | null): void {
  executorForTests = e;
}

/** Исполнение одного вызова инструмента по дескриптору реестра. */
export async function executeToolCall(
  snap: RegistrySnapshot,
  name: string,
  args: unknown,
  ctx: ToolCallCtx,
): Promise<ToolCallResult> {
  const t0 = Date.now();
  const desc = snap.tools.find((t) => t.name === name);
  if (!desc) {
    return result(false, JSON.stringify({ ok: false, outcome: "rejected", reason: "unknown tool" }), {
      outcome: "rejected",
      voice: "Такого инструмента нет",
    });
  }
  // MCP (ЭТАП 2): общий контракт — operation_id до вызова, один upstream-
  // вызов без retry, connect-сбой → unavailable, таймаут после отправки
  // write → unconfirmed + mutated. Счётчик «одна мутация за ход» — общий,
  // в brain-роутере (по side_effect дескриптора, включая MCP).
  if (desc.executor === "mcp") {
    return executeOwnerMcpTool(desc as OwnerMcpToolDescriptor, args, {
      station: ctx.station,
      agent: ctx.agent,
      mutations: ctx.mutations,
      remainingMs: ctx.remainingMs,
      turnId: ctx.turnId,
    });
  }
  if (desc.name === "light.set") {
    const parsed = parseLightArgs(desc, args);
    if ("error" in parsed) {
      return result(false, JSON.stringify({ ok: false, outcome: "rejected", reason: parsed.error }), {
        outcome: "rejected",
        voice: "Не понимаю, какой свет",
      });
    }
    if (ctx.mutations === "block") {
      // dry_run: честный blocked без вызова исполнителя (§3.4).
      audit("tools.call", { turn_id: ctx.turnId, tool: name, outcome: "blocked", mutations: "block" }, ctx.station.id, ctx.agent.id);
      return result(false, JSON.stringify({ ok: false, outcome: "rejected", reason: "blocked (dry_run)" }), {
        outcome: "rejected",
        voice: "Пока не выполняю: режим без изменений",
      });
    }
    const lights = registryLights();
    const light = lights.find((l) => l.name === parsed.light || l.aliases.includes(parsed.light));
    if (!light) {
      return result(false, JSON.stringify({ ok: false, outcome: "rejected", reason: "no such light" }), {
        outcome: "rejected",
        voice: "Такой лампы нет",
      });
    }
    // operation_id создаёт сервер ДО вызова исполнителя (§3.6).
    const opId = operationId();
    const action = parsed.on ? "turn_on" : "turn_off";
    const budget = Math.min(desc.timeout_ms, Math.max(1, ctx.remainingMs()));
    audit("tools.call", { turn_id: ctx.turnId, tool: name, light: parsed.light, on: parsed.on, op_id: opId, started: true }, ctx.station.id, ctx.agent.id);
    try {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const r = await Promise.race([
        executor().execute({ deviceId: light.deviceId, action, operation_id: opId }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("tools deadline")), budget);
        }),
      ]).finally(() => {
        if (timer) clearTimeout(timer);
      });
      const mutated = r.outcome === "executed" || r.outcome === "unconfirmed" || r.outcome === "unavailable";
      audit(
        "tools.call",
        { turn_id: ctx.turnId, tool: name, light: parsed.light, on: parsed.on, op_id: opId, outcome: r.outcome, via: r.via, ms: Math.round(r.ms), mutated },
        ctx.station.id,
        ctx.agent.id,
      );
      return result(
        r.outcome === "executed" || r.outcome === "no_op",
        JSON.stringify({ ok: r.outcome === "executed" || r.outcome === "no_op", outcome: r.outcome, text: r.text, operation_id: opId, ms: Math.round(r.ms) }),
        { outcome: r.outcome, operationId: opId, voice: r.text, mutated, ms: Math.round(r.ms) },
      );
    } catch (e) {
      // Дедлайн упал во время мутации: исход неизвестен, повторной записи нет.
      audit("tools.call", { turn_id: ctx.turnId, tool: name, light: parsed.light, on: parsed.on, op_id: opId, outcome: "unconfirmed", error: "deadline" }, ctx.station.id, ctx.agent.id);
      return result(false, JSON.stringify({ ok: false, outcome: "unconfirmed", reason: "timeout", operation_id: opId }), {
        outcome: "unconfirmed",
        operationId: opId,
        voice: "Не уверена, что команда дошла",
        mutated: true,
        ms: Date.now() - t0,
      });
    }
  }
  if (desc.name === "home.status") {
    let target: string | undefined;
    if (args && typeof args === "object" && !Array.isArray(args)) {
      const o = args as Record<string, unknown>;
      if (o.light !== undefined) {
        if (typeof o.light !== "string") return result(false, JSON.stringify({ ok: false, outcome: "rejected", reason: "light must be string" }), { outcome: "rejected" });
        target = o.light.trim().toLowerCase();
      }
    }
    const lights = registryLights().filter((l) => !target || l.name === target || l.aliases.includes(target));
    const budget = Math.min(desc.timeout_ms, Math.max(1, ctx.remainingMs()));
    const states: { light: string; state: string }[] = [];
    const ex = executor();
    // Проба исполнителя ограничена собственным readback-бюджетом (~2.5 с):
    // не подрезаем её короче — иначе честное чтение станет «unknown».
    const per = Math.max(2500, Math.floor(budget / Math.max(1, lights.length)));
    for (const l of lights) {
      // 1) подтверждённый кэш исполнителя (TTL внутри get) — честный источник
      // сразу после мутации; 2) проба readback; 3) unknown — без выдумок.
      const cached = ex.get(l.deviceId);
      if (cached) {
        states.push({ light: l.name, state: cached.on ? "on" : "off" });
        continue;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const st = await Promise.race([
          ex.probe(l.deviceId),
          new Promise<null>((r) => {
            timer = setTimeout(() => r(null), per);
          }),
        ]).finally(() => {
          if (timer) clearTimeout(timer);
        });
        states.push({ light: l.name, state: st === null ? "unknown" : st.on ? "on" : "off" });
      } catch {
        states.push({ light: l.name, state: "unknown" });
      }
    }
    const text = JSON.stringify({ ok: true, lights: states });
    // Короткая голосовая форма: для прямого ответа при нехватке времени
    // на второй model-раунд (§5) — статус тоже должен уметь звучать.
    const voice =
      states.length === 1
        ? states[0].state === "on"
          ? `Свет ${states[0].light} горит`
          : states[0].state === "off"
            ? `Свет ${states[0].light} выключен`
            : `Состояние ${states[0].light} неизвестно`
        : states.map((s) => `${s.light}: ${s.state === "on" ? "горит" : s.state === "off" ? "выключен" : "неизвестно"}`).join(", ");
    audit("tools.call", { turn_id: ctx.turnId, tool: name, target: target ?? "all", states }, ctx.station.id, ctx.agent.id);
    return result(true, text, { ms: Date.now() - t0, voice });
  }
  if (desc.name === "home.query") {
    const parsed = parseHomeQueryArgs(args);
    if ("error" in parsed) {
      audit("tools.call", { turn_id: ctx.turnId, tool: name, outcome: "rejected", reason: parsed.error }, ctx.station.id, ctx.agent.id);
      return result(false, JSON.stringify({ ok: false, outcome: "rejected", reason: parsed.error }), {
        outcome: "rejected",
        voice: "Не поняла, что именно показать",
      });
    }
    const a = parsed.args;
    const brief = { what: a.what, area: a.area, name: a.name, domain: a.domain };
    // Только чтение: dry_run его не блокирует, исполнитель и guardHome
    // (записи turn_on/turn_off по точному entity_id) здесь не участвуют.
    const r = await getHomeQuery().run(a, Math.min(desc.timeout_ms, Math.max(1, ctx.remainingMs())));
    audit("tools.call", { turn_id: ctx.turnId, tool: name, ...brief, outcome: r.outcome, ms: Math.round(r.ms), ...r.summary }, ctx.station.id, ctx.agent.id);
    return result(r.ok, r.text, { outcome: r.outcome, voice: r.voice, ms: Math.round(r.ms) });
  }
  return result(false, JSON.stringify({ ok: false, outcome: "rejected", reason: "executor missing" }), { outcome: "rejected" });
}
// СВЕРКА 06.12.2026: сверен полностью — расхождения с dist-old/tools_registry.js только TS-типы (унии side_effect/target_kind и др.); блок ctx.mutations === "block" (dry_run) и home.query/home.status/light.set на месте. Journal: add + патчи.
